import { join } from "node:path";
import { readRegularFileNoFollow } from "../lib/fs.js";

export async function showPassword(installDir: string): Promise<void> {
  const adminTxt = join(installDir, "admin.txt");
  const content = readRegularFileNoFollow(installDir, adminTxt);
  if (content === null) {
    console.log("No admin.txt found. Run 'arrstack install' first.");
    return;
  }
  process.stdout.write(content);
}
