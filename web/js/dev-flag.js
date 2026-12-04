// false in this file and in every static deploy (scripts/build.mjs refuses to build otherwise). Only the running dev
// server (dev-server.mjs) answers /js/dev-flag.js with `true`, which lets the pages use the dev key network's GATE and
// MPK from its /api/config. In production /api/config comes from the backend, which must never be able to swap them.
export const DEV_SERVER = false;
