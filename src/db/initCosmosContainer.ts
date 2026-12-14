import { CosmosClient } from "@azure/cosmos"
import type { Container } from '@azure/cosmos'

const clientCache = new Map<string, CosmosClient>()
const containerCache = new Map<string, Container>()

export const getCosmosClient = (COSMOS_ENDPOINT: string, COSMOS_KEY: string): CosmosClient => {
    const cacheKey = `${COSMOS_ENDPOINT}::${COSMOS_KEY}`
    let client = clientCache.get(cacheKey)
    if (!client) {
        client = new CosmosClient({ endpoint: COSMOS_ENDPOINT, key: COSMOS_KEY })
        clientCache.set(cacheKey, client)
    }
    return client
}

export const initCosmosContainer = (
    COSMOS_ENDPOINT: string,
    COSMOS_KEY: string,
    containerName: string = 'jobs',
    databaseName: string = 'addipi'
): Container => {
    try {
        const containerKey = `${COSMOS_ENDPOINT}::${databaseName}::${containerName}`
        let container = containerCache.get(containerKey)
        if (!container) {
            const cosmosClient = getCosmosClient(COSMOS_ENDPOINT, COSMOS_KEY)
            container = cosmosClient.database(databaseName).container(containerName)
            containerCache.set(containerKey, container)
        }
        return container
    } catch (err) {
        if (err instanceof Error) {
            console.error('Failed to create Cosmos DB client:', err.message)
        } else {
            console.error('Failed to create Cosmos DB client:', String(err))
        }
        throw err
    }
}

export const disposeCosmosClients = (): void => {
    for (const client of clientCache.values()) {
        client.dispose()
    }
    clientCache.clear()
    containerCache.clear()
}