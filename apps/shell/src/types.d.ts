/**
 * Catch-all declarations for the few `?url` / `?raw` Vite suffix
 * imports the renderer uses to bundle binary assets.
 */
declare module "*?url" {
  const url: string;
  export default url;
}

declare module "*?raw" {
  const content: string;
  export default content;
}
