/**
 * Assemble the functions into the catalog DuckDB attaches.
 *
 * Function implementations live in functions.ts; HTTP and authentication in api.ts.
 */

import { type CatalogDescriptor, ReadOnlyCatalogInterface, utf8, type VgiFunction } from "@query-farm/vgi";
import { API_SECRET_TYPE, credentialOptions } from "./api.ts";
import { customSearch, extractPages, readPage, webSearch } from "./functions.ts";
import { CATALOG_COMMENT, CATALOG_NAME, CATALOG_TAGS, SCHEMA_COMMENT, SCHEMA_TAGS, SOURCE_URL } from "./meta.ts";

export const FUNCTIONS: VgiFunction[] = [webSearch, customSearch, readPage, extractPages];

interface Example {
  description: string;
  sql: string;
}

/**
 * Publish each function's examples as `vgi.example_queries` (with descriptions).
 *
 * Overloads share one SQL name, so their examples are merged per name.
 * Returns every example, for the schema-level list.
 */
function stampExampleQueries(functions: VgiFunction[]): Example[] {
  const byName = new Map<string, Example[]>();
  for (const fn of functions) {
    const bucket = byName.get(fn.meta.name) ?? [];
    byName.set(fn.meta.name, bucket);
    for (const ex of fn.meta.examples ?? []) {
      if (!bucket.some((e) => e.sql === ex.sql)) bucket.push({ description: ex.description, sql: ex.sql });
    }
  }
  for (const fn of functions) {
    fn.meta.tags = { ...fn.meta.tags, "vgi.example_queries": JSON.stringify(byName.get(fn.meta.name)) };
  }
  return [...byName.values()].flat();
}

const ALL_EXAMPLES = stampExampleQueries(FUNCTIONS);

export const CATALOG: CatalogDescriptor = {
  name: CATALOG_NAME,
  comment: CATALOG_COMMENT,
  sourceUrl: SOURCE_URL,
  tags: CATALOG_TAGS,
  secretTypes: [API_SECRET_TYPE],
  attachOptions: [
    {
      name: "api_key",
      type: utf8(),
      secret: true,
      description:
        "SpecStream API key for this attachment; encrypted by VGI and redacted in discovery. Overrides default secrets and environment.",
    },
    {
      name: "secret_name",
      type: utf8(),
      description:
        "Choose a DuckDB secret of TYPE specstream by name. Mutually exclusive with API_KEY; missing named secrets never fall back.",
    },
  ],
  schemas: [
    {
      path: ["main"],
      comment: SCHEMA_COMMENT,
      functions: FUNCTIONS,
      tags: { ...SCHEMA_TAGS, "vgi.example_queries": JSON.stringify(ALL_EXAMPLES) },
    },
  ],
};

/** Validate options without keeping credentials in mutable catalog state. */
export class SpecStreamCatalog extends ReadOnlyCatalogInterface {
  override attach(
    ...args: Parameters<ReadOnlyCatalogInterface["attach"]>
  ): ReturnType<ReadOnlyCatalogInterface["attach"]> {
    credentialOptions(args[1] ?? {});
    return super.attach(...args);
  }
}
