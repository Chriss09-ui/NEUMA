import { errorField } from "../src/runtime/type-boundary.mjs";

// Windows can reserve a range that includes a fixture's path-derived lock port.
// Only choose a new empty fixture before the first startup. Never retry the application itself.
export async function windowsFixtureDirectory(first: string, acquire: (path: string) => Promise<{ release(): Promise<void> }>) {
  for (let attempt = 0; ; attempt++) {
    const directory = attempt ? `${first} ${attempt}` : first;
    let lock;
    try { lock = await acquire(directory); }
    catch (error) {
      if (attempt >= 4 || errorField(error, "code") !== "EACCES" || errorField(error, "syscall") !== "listen"
        || errorField(error, "address") !== "127.0.0.1") throw error;
      continue;
    }
    await lock.release();
    return directory;
  }
}
