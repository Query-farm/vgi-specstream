/**
 * The worker entry point.
 *
 *   bin/vgi-specstream-worker                      # stdio: what DuckDB launches by default
 *   bin/vgi-specstream-worker --http --port 8000   # HTTP: for Docker / hosted deploys
 *   bin/vgi-specstream-worker --help
 *
 * Attach it from DuckDB:
 *
 *   ATTACH 'specstream' (TYPE vgi, LOCATION '/abs/path/to/bin/vgi-specstream-worker');
 */

import { CATALOG, SpecStreamCatalog } from "./catalog.ts";
import { serve } from "./cli.ts";
import { CATALOG_DOC_LLM, SOURCE_URL, VERSION } from "./meta.ts";

if (import.meta.main) {
  serve(CATALOG, {
    version: VERSION,
    doc: CATALOG_DOC_LLM,
    repositoryUrl: SOURCE_URL,
    catalogInterface: (catalog, registry) => new SpecStreamCatalog(catalog, registry),
  });
}
