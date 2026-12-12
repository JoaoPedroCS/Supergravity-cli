import { preloadProductionReact } from "../src/react-runtime.js";

// Imported first by bench.ts, so the benchmark measures the build the CLI ships.
preloadProductionReact();
