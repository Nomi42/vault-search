/**
 * vault-search — public API entry point.
 *
 * Re-exports the SDK types and factory function for programmatic use.
 */
export {
  createVaultSearch,
  type VaultSearch,
  type VaultSearchOptions,
  type SearchOptions,
  type ReindexOptions,
  type ReindexResult,
  type StatusResult,
  type SearchResult,
  type ReadResult,
} from './sdk.js';
