import type { Device } from "../../contract/environment";

/** True when this node advertises sandbox compute-pool capability (`jarvy-node`, A108, A115). */
export const isComputeNode = (device: Device): boolean =>
  Boolean(device.sandbox) || device.capabilities.includes("sandbox");
