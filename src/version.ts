// The bridge's version and the version of the Paseo client it is pinned to, from its package.json.
import pkg from "../package.json" with { type: "json" };

export const BRIDGE_VERSION: string = pkg.version;
/** The exact `@getpaseo/client` version the bridge depends on. */
export const CLIENT_VERSION: string = pkg.dependencies["@getpaseo/client"];
