# Runs the sitelooper MCP server (stdio) from the published npm package.
# Used by Glama's build test to start the server and list its tools; it needs no
# API key or browser for that. Bump the version with each npm release
# (scripts/check-release-versions.mjs checks it).
FROM node:22-slim
RUN npm install -g sitelooper@0.8.1
CMD ["sitelooper", "mcp"]
