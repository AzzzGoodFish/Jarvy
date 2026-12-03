import { AgyDriver } from "./agy-driver.js";
import type { CliDriver } from "./driver.js";

const drivers: readonly CliDriver[] = [new AgyDriver()];

export function cliDriverById(id: string): CliDriver | undefined {
  return drivers.find(driver => driver.id === id);
}

export function cliDriverByBackendKind(backendKind: string): CliDriver | undefined {
  return drivers.find(driver => driver.backendKind === backendKind);
}
