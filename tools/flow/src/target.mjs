// The build's target. build.mjs resolves this import to ./target.production.mjs or ./target.staging.mjs,
// so each bundle holds one target's addresses and no other. Running src/ directly gets staging.
export * from "./target.staging.mjs";
