import type { Service } from "../catalog/schema.js";
import { renderFile } from "./engine.js";

export interface ComposeOptions {
  installDir: string;
  storageRoot: string;
  extraPaths: string[];
  puid: number;
  pgid: number;
  timezone: string;
  apiKeys: Record<string, string>;
  gpu: {
    vendor: "intel" | "amd" | "nvidia" | "none";
    device_name?: string;
    render_gid?: number;
    video_gid?: number;
  };
  vpn: {
    enabled: boolean;
    provider?: string;
    type?: "wireguard" | "openvpn";
    private_key?: string;
    addresses?: string;
    countries?: string;
    endpoint_ip?: string;
    endpoint_port?: number;
    server_public_key?: string;
  };
  // LAN-only when "none"; reverse-proxy-fronted otherwise. Controls whether
  // admin ports bind to 0.0.0.0 (LAN) or 127.0.0.1 (behind Caddy).
  remoteMode: "none" | "duckdns" | "cloudflare";
}

interface DataMount {
  src: string;
  dst: string;
  // Bind mode. Only set for volumes that should be read-only inside the
  // container (e.g. Caddyfile). Omitted = default rw.
  mode?: "ro";
  // When src/dst contains YAML or Compose short-syntax special characters
  // (`:`, `#`, quotes, brackets, backslashes, or control chars), render Compose
  // long syntax with JSON-encoded YAML strings so comments or colon splitting
  // never alter the intended mount.
  longSyntax?: boolean;
  quotedSrc?: string;
  quotedDst?: string;
}

const UNSAFE_SHORT_MOUNT_RE = /[:$#"'\\`[\]{},\n\r\t\u2028\u2029\ufffe\uffff]|\p{Cc}/u;

function yamlDoubleQuote(s: string): string {
  // JSON.stringify leaves DEL (U+007F), C1 control chars (U+0080-U+009F),
  // Unicode line/paragraph separators (U+2028/U+2029), and noncharacters
  // (U+FFFE/U+FFFF) raw, which YAML 1.2 / Go yaml/v3 rejects or breaks lines
  // on; escape them to \uXXXX.
  return JSON.stringify(s).replace(/[\u007f-\u009f\u2028\u2029\ufffe\uffff]/g, (ch) =>
    `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function finalizeMount(mount: { src: string; dst: string; mode?: "ro" }): DataMount {
  // Escape literal '$' as '$$' so Docker Compose never interpolates variables
  // inside bind-mount paths (including installDir or legacy paths).
  const safeSrc = mount.src.replace(/\$/g, "$$$$");
  const safeDst = mount.dst.replace(/\$/g, "$$$$");
  const needsLongSyntax =
    UNSAFE_SHORT_MOUNT_RE.test(mount.src) ||
    UNSAFE_SHORT_MOUNT_RE.test(mount.dst) ||
    /^\s|\s$/.test(mount.src);
  if (!needsLongSyntax) {
    return mount;
  }
  return {
    ...mount,
    src: safeSrc,
    dst: safeDst,
    longSyntax: true,
    quotedSrc: yamlDoubleQuote(safeSrc),
    quotedDst: yamlDoubleQuote(safeDst),
  };
}

interface EnvEntry {
  key: string;
  value: string;
}

interface PortBinding {
  binding: string; // e.g. "127.0.0.1:8989:8989" or "0.0.0.0:443:443"
}

// A depends_on edge. `condition` upgrades it to compose long-form
// (`gluetun: { condition: service_healthy }`); without it the template emits
// the short-form list entry (`- gluetun`).
interface DependsOnEntry {
  service: string;
  condition?: string;
}

interface Healthcheck {
  test: string;
  interval: string;
  timeout: string;
  retries: number;
  start_period: string;
}

interface ServiceContext {
  id: string;
  image: string;
  tag: string;
  build?: { context: string; dockerfile: string };
  configPath: string;
  configMount: DataMount;
  ports: PortBinding[];
  apiKeyEnv: string | undefined;
  apiKey: string | undefined;
  extraEnv: EnvEntry[];
  dataMounts: DataMount[];
  devices: string[];
  capAdd: string[];
  groupAdd: string[];
  dependsOn: DependsOnEntry[];
  // When any dependsOn entry carries a condition, the whole block must be
  // rendered in compose long-form (a map of service -> {condition}); the two
  // forms can't be mixed on one service.
  dependsOnLongForm: boolean;
  healthcheck?: Healthcheck;
  // Compose container labels (e.g. the deunhealth auto-restart marker on qbit).
  labels: string[];
  vpnNetwork: boolean;
  networks: string[];
  readOnly?: boolean;
  tmpfs: string[];
}

// All services bind to 0.0.0.0 in every mode. On the LAN, users can always
// reach services via both http://{hostIp}:{port} AND (if enabled) the local
// DNS vhost http://{svc}.{tld}. In duckdns/cloudflare mode, Caddy additionally
// exposes https://{svc}.{domain} on 80/443 — which is the ONLY surface the
// user should port-forward to the public internet. Keeping port bindings on
// 0.0.0.0 (rather than loopback-only) does not weaken that boundary: whether
// the LAN port map is reachable from the internet is governed by the router's
// port-forwarding rules, not by the container's bindHost. Forwarding only
// 80/443 keeps every admin port LAN-only; forwarding nothing keeps the whole
// stack LAN-only. Binding to 127.0.0.1 would just make LAN access impossible
// too, which was the bug the user reported.

// Caddy needs DNS plugins (caddy-dns/cloudflare, caddy-dns/duckdns) only for
// DNS-01 ACME challenges, i.e. duckdns and cloudflare remote modes. In LAN
// mode the stock image is enough and ~80 MB lighter. For remote modes we
// prefer a prebuilt image on ghcr; the build: block is the fallback when
// that pull fails.
const CADDY_PREBUILT_IMAGE = "ghcr.io/lavx/arrstack-caddy";
const CADDY_PREBUILT_TAG = "latest";
function resolveCaddyImage(svc: Service, remoteMode: ComposeOptions["remoteMode"]) {
  if (svc.id !== "caddy") {
    return { image: svc.image, tag: svc.tag, build: svc.build };
  }
  if (remoteMode === "none") {
    return { image: "caddy", tag: "latest", build: undefined };
  }
  return {
    image: CADDY_PREBUILT_IMAGE,
    tag: CADDY_PREBUILT_TAG,
    build: svc.build,
  };
}

interface ComposeContext {
  installDir: string;
  storageRoot: string;
  puid: number;
  pgid: number;
  timezone: string;
  hasBazarrDockerProxy: boolean;
  services: ServiceContext[];
}

function buildDataMounts(svc: Service, storageRoot: string, extraPaths: string[]): DataMount[] {
  const mounts: DataMount[] = [];
  for (const [role, containerPath] of Object.entries(svc.mounts)) {
    // `data` mounts the whole storageRoot into the container (TRaSH layout):
    // the container sees /data/torrents/... and /data/media/... under one
    // shared root so Sonarr/Radarr can hardlink from downloads to media.
    if (role === "data") {
      mounts.push({ src: storageRoot, dst: containerPath });
    } else if (role === "downloads") {
      mounts.push({ src: `${storageRoot}/torrents`, dst: containerPath });
    } else if (role === "tv") {
      mounts.push({ src: `${storageRoot}/media/tv`, dst: containerPath });
    } else if (role === "movies") {
      mounts.push({ src: `${storageRoot}/media/movies`, dst: containerPath });
    } else if (role === "media") {
      mounts.push({ src: `${storageRoot}/media`, dst: containerPath });
    } else if (role === "transcode_cache") {
      mounts.push({ src: `${storageRoot}/transcode_cache`, dst: containerPath });
    } else {
      mounts.push({ src: `${storageRoot}/${role}`, dst: containerPath });
    }
  }
  // Extra scan paths (additional drives) only get mounted into services that
  // already have a /data mount — i.e. the media/downloads pipeline. Mount each
  // under /data/extra-N so paths like /data/extra-0/movies are valid inside
  // containers and match what install.ts passes to the arr APIs.
  const hasDataMount = Object.keys(svc.mounts).includes("data");
  if (hasDataMount) {
    extraPaths.forEach((extraPath, i) => {
      mounts.push({ src: extraPath, dst: `/data/extra-${i}` });
    });
  }
  return mounts;
}

function buildDevices(svc: Service, gpu: ComposeOptions["gpu"]): string[] {
  // extraDevices are service-intrinsic (e.g. /dev/net/tun for gluetun) and
  // must be emitted regardless of GPU wiring.
  const devices: string[] = [...svc.extraDevices];
  if (!svc.hwaccelSupport || gpu.vendor === "none") return devices;
  if (gpu.vendor === "nvidia") return devices;
  // Intel/AMD use the DRI render node. `gpu.device_name` holds the
  // human-readable lspci string and must not be passed to Docker as a path.
  if (gpu.vendor === "intel" || gpu.vendor === "amd") devices.push("/dev/dri/renderD128");
  return devices;
}

function buildGroupAdd(svc: Service, gpu: ComposeOptions["gpu"]): string[] {
  if (!svc.hwaccelSupport || gpu.vendor === "none") return [];
  if (gpu.vendor === "nvidia") return [];
  const groups: string[] = [];
  if (gpu.render_gid !== undefined) groups.push(String(gpu.render_gid));
  if (gpu.video_gid !== undefined) groups.push(String(gpu.video_gid));
  return groups;
}

function isVpnRouted(svc: Service, vpn: ComposeOptions["vpn"]): boolean {
  return svc.id === "qbittorrent" && vpn.enabled;
}

// gluetun ships a built-in HEALTHCHECK, but we render one explicitly so that
// `depends_on: { gluetun: { condition: service_healthy } }` keeps working even
// if a future image drops it. `/gluetun-entrypoint healthcheck` pings the
// tunnel; start_period covers the WireGuard handshake + firewall setup before
// the first probe counts against retries.
const GLUETUN_HEALTHCHECK: Healthcheck = {
  test: '["CMD", "/gluetun-entrypoint", "healthcheck"]',
  interval: "10s",
  timeout: "10s",
  retries: 6,
  start_period: "30s",
};

// Label read by the deunhealth sidecar: it restarts any container carrying it
// when Docker reports it unhealthy. We put it on qBittorrent only.
const DEUNHEALTH_LABEL = "deunhealth.restart.on.unhealthy=true";

// Turn a catalog `health` block into a container healthcheck. gluetun keeps its
// bespoke probe. For everything else we only render `http` blocks: the probe is
// curl-OR-wget (every arr/media image ships at least one; e.g. jellyseerr has
// only wget, bazarr only curl) hitting an unauthenticated endpoint, so a real
// 200 is required to count as healthy. `tcp` blocks (caddy, recyclarr) are
// skipped: a bare port-open check needs nc, which many images lack, and caddy's
// :80 can legitimately 404 on an unmatched host. Timings are generous so a slow
// first boot doesn't flap to unhealthy.
function buildHealthcheck(svc: Service): Healthcheck | undefined {
  if (svc.id === "gluetun") return GLUETUN_HEALTHCHECK;
  const h = svc.health;
  if (!h || h.type !== "http" || !h.path || h.port <= 0) return undefined;
  const url = `http://127.0.0.1:${h.port}${h.path}`;
  return {
    test: `["CMD-SHELL", "curl -fsS -o /dev/null ${url} || wget -q -O /dev/null ${url} || exit 1"]`,
    interval: "30s",
    timeout: "10s",
    retries: 5,
    start_period: "45s",
  };
}

// Healthcheck for a VPN-routed service (qBittorrent inside gluetun's netns).
// A loopback WebUI probe is the WRONG signal: after a reboot the container can
// be orphaned from gluetun's netns with its published port dead, yet its own
// 127.0.0.1:8080 still answers, so Docker keeps it `healthy` and deunhealth
// never restarts it. Probe gluetun's control server instead. Because qbit shares
// gluetun's netns it can reach the control server on 127.0.0.1:8000, but ONLY
// while it sits in gluetun's LIVE netns; an orphaned/stale netns has no such
// listener, so the probe fails and deunhealth restarts qbit. Crucially the
// control server is up whenever the gluetun CONTAINER is up, independent of the
// tunnel/WAN, so a real VPN outage does NOT restart-loop qbit (unlike an
// external connectivity check), and there's no third-party dependency. `-f` is
// omitted so an auth 401 still counts as reachable; only a refused connection
// (orphaned netns) fails. curl is used directly (LSIO qbit ships it) since
// busybox wget can't distinguish a 401 from a refused connection.
const GLUETUN_CONTROL_URL = "http://127.0.0.1:8000/v1/publicip/ip";
function buildVpnHealthcheck(webuiPort: number): Healthcheck {
  // Healthy requires BOTH legs. Leg 1 (gluetun's control server) proves qbit is
  // in gluetun's LIVE netns, catching the reboot orphaned-netns case; no -f, so
  // an auth 401 still counts as reachable, and it stays green during a real
  // tunnel outage (the container is up). Leg 2 (qbit's own WebUI) catches a
  // hung/crashed qbit while gluetun is up, which leg 1 alone would miss; -f so a
  // non-2xx or timed-out UI fails. Either leg failing -> unhealthy -> deunhealth
  // restarts qbit.
  const webui = `http://127.0.0.1:${webuiPort}/`;
  return {
    test: `["CMD-SHELL", "curl -sS -m 10 -o /dev/null ${GLUETUN_CONTROL_URL} && curl -fsS -m 10 -o /dev/null ${webui} || exit 1"]`,
    interval: "30s",
    timeout: "10s",
    retries: 3,
    start_period: "40s",
  };
}

// Translates the wizard's VPN state into the env vars gluetun expects
// (VPN_SERVICE_PROVIDER / VPN_TYPE / WIREGUARD_* / SERVER_COUNTRIES / custom
// endpoint tuple). Only emitted for the gluetun service and only when VPN
// is enabled.
function buildGluetunEnv(vpn: ComposeOptions["vpn"]): EnvEntry[] {
  if (!vpn.enabled) return [];
  const env: EnvEntry[] = [];
  if (vpn.provider) env.push({ key: "VPN_SERVICE_PROVIDER", value: vpn.provider });
  env.push({ key: "VPN_TYPE", value: vpn.type ?? "wireguard" });
  if (vpn.private_key) env.push({ key: "WIREGUARD_PRIVATE_KEY", value: vpn.private_key });
  if (vpn.addresses) env.push({ key: "WIREGUARD_ADDRESSES", value: vpn.addresses });
  if (vpn.countries) env.push({ key: "SERVER_COUNTRIES", value: vpn.countries });
  if (vpn.provider === "custom") {
    if (vpn.endpoint_ip) env.push({ key: "VPN_ENDPOINT_IP", value: vpn.endpoint_ip });
    if (vpn.endpoint_port !== undefined) {
      env.push({ key: "VPN_ENDPOINT_PORT", value: String(vpn.endpoint_port) });
    }
    if (vpn.server_public_key) {
      env.push({ key: "WIREGUARD_PUBLIC_KEY", value: vpn.server_public_key });
    }
  }
  return env;
}

export function buildComposeContext(services: Service[], opts: ComposeOptions): ComposeContext {
  // Every VPN-routed service runs inside gluetun's netns and gets `ports: []`,
  // so its WebUI port has to be published by gluetun instead. Collect those
  // ports once and hand them to the gluetun service below. Generic, so any
  // future routed service (not just qBittorrent) is exposed automatically.
  const vpnRoutedPorts: number[] = opts.vpn.enabled
    ? services.filter((svc) => isVpnRouted(svc, opts.vpn)).flatMap((svc) => svc.ports)
    : [];

  // Catalog dependsOn edges describe the full stack, but the wizard lets users
  // deselect services. A dangling edge (Sonarr -> Prowlarr when Prowlarr is
  // unchecked) makes `docker compose` reject the whole project with
  // "depends on undefined service". Drop edges to services not being rendered.
  const enabledIds = new Set(services.map((svc) => svc.id));
  const hasBazarrDockerProxy = enabledIds.has("bazarr-docker-proxy");

  const serviceContexts: ServiceContext[] = services.map((svc) => {
    const vpnNetwork = isVpnRouted(svc, opts.vpn);
    const apiKeyEnv = svc.apiKeyEnv;
    const apiKey = apiKeyEnv ? opts.apiKeys[svc.id] : undefined;

    const extraEnv: EnvEntry[] = Object.entries(svc.envVars).map(([key, value]) => ({
      key,
      value,
    }));
    if (svc.id === "gluetun") {
      extraEnv.push(...buildGluetunEnv(opts.vpn));
    }
    if (svc.id === "bazarr" && enabledIds.has("flaresolverr")) {
      // Bazarr+ 2.8+ reads FLARESOLVERR_URL as the host-wide fallback endpoint
      // leased to any Subtitle Hub plugin declaring flaresolverr.v1 capability
      // (a user-saved endpoints.flaresolverr_v1_url setting still takes precedence).
      extraEnv.push({ key: "FLARESOLVERR_URL", value: "http://flaresolverr:8191/v1" });
    }
    if (svc.id === "bazarr" && hasBazarrDockerProxy) {
      // Opt-in Bazarr+ 2.8+ Docker OCI managed service runtime (AI Harness,
      // Whisper GPU CUDA/Vulkan) via an internal-only socket proxy network.
      extraEnv.push({ key: "BAZARR_MANAGED_CONTAINERS", value: "true" });
      extraEnv.push({ key: "DOCKER_HOST", value: "tcp://bazarr-docker-proxy:2375" });
    }

    // gluetun publishes its own declared ports plus every VPN-routed service's
    // ports. VPN-routed services themselves publish nothing (they share
    // gluetun's network). Everything else binds its declared ports directly.
    const ownPorts =
      svc.id === "gluetun" ? [...svc.ports, ...vpnRoutedPorts] : vpnNetwork ? [] : svc.ports;
    const ports: PortBinding[] = ownPorts.map((p) => ({ binding: `0.0.0.0:${p}:${p}` }));

    // VPN-routed services must wait for gluetun to be *healthy* (tunnel up)
    // before they attach to its netns, otherwise a gluetun restart mid-boot
    // leaves a stale namespace path and `docker compose up` aborts with the
    // cryptic `lstat /proc/<pid>/ns/net: no such file or directory`.
    const dependsOn: DependsOnEntry[] = svc.dependsOn
      .filter((service) => enabledIds.has(service))
      .map((service) => ({ service }));
    if (svc.id === "bazarr" && hasBazarrDockerProxy) {
      dependsOn.push({ service: "bazarr-docker-proxy" });
    }
    if (vpnNetwork) {
      dependsOn.push({ service: "gluetun", condition: "service_healthy" });
    }
    const dependsOnLongForm = dependsOn.some((d) => d.condition !== undefined);

    // VPN-routed services need a tunnel-connectivity probe (see buildVpnHealthcheck)
    // so deunhealth can actually detect the reboot orphaned-netns state; a plain
    // loopback probe would pass even when the published port is dead.
    const healthcheck = vpnNetwork
      ? buildVpnHealthcheck(svc.health?.port ?? 8080)
      : buildHealthcheck(svc);

    // Only qBittorrent is auto-restarted by deunhealth. On a host reboot Docker
    // ignores depends_on ordering, so qbit (network_mode: service:gluetun) can
    // start before gluetun and end up orphaned from its netns with its WebUI
    // port dead. restart: unless-stopped won't help because qbit is up, just
    // broken. Its healthcheck flips it to unhealthy and deunhealth restarts it
    // once gluetun is ready. Labeling only qbit means nothing else is touched.
    const labels: string[] = [];
    if (vpnNetwork) {
      labels.push(DEUNHEALTH_LABEL);
    }

    const caddyImage = resolveCaddyImage(svc, opts.remoteMode);

    const dataMounts = buildDataMounts(svc, opts.storageRoot, opts.extraPaths);
    if (svc.id === "deunhealth" || svc.id === "bazarr-docker-proxy") {
      // deunhealth watches Docker health and restarts labeled containers;
      // bazarr-docker-proxy exposes a scoped Docker Engine API to Bazarr+ on
      // an internal-only network. A read-only socket bind still permits API
      // calls over the Unix socket while preventing socket file replacement.
      dataMounts.push({
        src: "/var/run/docker.sock",
        dst: "/var/run/docker.sock",
        mode: "ro",
      });
    }
    if (svc.id === "caddy") {
      // The renderer writes {installDir}/Caddyfile to disk, but the container
      // needs it at /etc/caddy/Caddyfile. Without this explicit mount Caddy
      // falls back to its built-in "Caddy works!" welcome page on every
      // vhost — which is the bug the user hit at http://{svc}.arrstack.local.
      dataMounts.push({
        src: `${opts.installDir}/Caddyfile`,
        dst: "/etc/caddy/Caddyfile",
        mode: "ro",
      });
    }

    const networks =
      svc.id === "bazarr-docker-proxy"
        ? ["bazarr_docker_api"]
        : svc.id === "bazarr" && hasBazarrDockerProxy
          ? ["arrstack", "bazarr_docker_api"]
          : ["arrstack"];
    const readOnly = svc.id === "bazarr-docker-proxy" ? true : undefined;
    const tmpfs = svc.id === "bazarr-docker-proxy" ? ["/run"] : [];

    const configMount = finalizeMount({
      src: `${opts.installDir}/config/${svc.id}`,
      dst: svc.configPath,
    });

    return {
      id: svc.id,
      image: caddyImage.image,
      tag: caddyImage.tag,
      build: caddyImage.build,
      configPath: svc.configPath,
      configMount,
      ports,
      apiKeyEnv,
      apiKey,
      extraEnv,
      dataMounts: dataMounts.map(finalizeMount),
      devices: buildDevices(svc, opts.gpu),
      capAdd: svc.capAdd,
      groupAdd: buildGroupAdd(svc, opts.gpu),
      dependsOn,
      dependsOnLongForm,
      healthcheck,
      labels,
      vpnNetwork,
      networks,
      readOnly,
      tmpfs,
    };
  });

  return {
    installDir: opts.installDir,
    storageRoot: opts.storageRoot,
    puid: opts.puid,
    pgid: opts.pgid,
    timezone: opts.timezone,
    hasBazarrDockerProxy,
    services: serviceContexts,
  };
}

export function renderCompose(services: Service[], opts: ComposeOptions): string {
  const context = buildComposeContext(services, opts);
  return renderFile("compose.yml.hbs", context as unknown as Record<string, unknown>);
}
