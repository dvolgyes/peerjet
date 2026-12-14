/**
 * The loopback address of the test server. It serves the site under a path, as GitHub Pages serves a project page.
 * `PEERJET_TEST_PORT` moves it; the default port is not 4173, which `vite preview` and other tools use.
 */
export const port = Number(process.env.PEERJET_TEST_PORT ?? 41740);
export const prefix = "/peerjet/";
export const origin = `http://127.0.0.1:${port}${prefix}`;
