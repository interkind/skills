// Where the production build works: interkind's production engine, its ensure-account service and
// Hedera mainnet. These are fixed. Nothing in the environment or the signer file can point the production
// build anywhere else, so neither a project's settings nor text an agent reads can steer what it signs for.
// build.mjs swaps this module in for ./target.mjs.
export const TARGET = {
  name: "production",
  engine: "https://engine.interkind.ai",
  identity: "https://accounts.interkind.ai/api/ensure-account",
  network: "mainnet",
  mirror: "https://mainnet.mirrornode.hedera.com",
};

// The engine and ensure-account service a command uses, and the engines the script may sign for.
export const endpoints = () => ({ engine: TARGET.engine, identity: TARGET.identity, engines: [TARGET.engine] });

// No maintainer signer: production signs only with what the user enrolled in the signer file, or a Bankr
// login they allow, never with a key from the environment.
export const maintainerSigner = () => undefined;
