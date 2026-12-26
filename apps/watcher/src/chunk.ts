export const MAX_CONTRACTS_PER_REQUEST = 25;
export const MAX_CONTRACT_IDS_PER_FILTER = 5;

/**
 * Split contract IDs into RPC request-sized groups.
 * `getEvents` allows at most 5 filters with 5 contract IDs each, so more than
 * 25 watched contracts must be split across several requests (UT-15).
 */
export function chunkContracts(
  contracts: readonly string[],
  contractsPerRequest = MAX_CONTRACTS_PER_REQUEST,
  contractIdsPerFilter = MAX_CONTRACT_IDS_PER_FILTER,
): string[][][] {
  if (contractsPerRequest <= 0 || contractIdsPerFilter <= 0) {
    throw new Error('chunk sizes must be positive');
  }

  const requests: string[][][] = [];
  for (let i = 0; i < contracts.length; i += contractsPerRequest) {
    const requestContracts = contracts.slice(i, i + contractsPerRequest);
    const filters: string[][] = [];
    for (let j = 0; j < requestContracts.length; j += contractIdsPerFilter) {
      filters.push(requestContracts.slice(j, j + contractIdsPerFilter));
    }
    requests.push(filters);
  }
  return requests;
}
