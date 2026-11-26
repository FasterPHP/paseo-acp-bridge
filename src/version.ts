// The bridge's version, from its package.json.
import pkg from "../package.json" with { type: "json" };

export const BRIDGE_VERSION: string = pkg.version;
