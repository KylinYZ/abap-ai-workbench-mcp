import { createSourceFetcher, type ADTClient, type SourceKind } from '../adt/index.js';
import type { SpoolJobClient } from '../adt/SpoolJobApi.js';
import { createContextAnalysisClient } from '../adt/ContextCompressionApi.js';
import { createUi5FilestoreClient } from '../adt/Ui5FilestoreApi.js';
import { createAmdpDiscoveryClient } from '../adt/AmdpDiscoveryApi.js';
import { createMessageClassReadClient } from '../adt/MessageClassReadApi.js';
import { createRevisionSourceClient } from '../adt/RevisionSourceApi.js';
import { createI18nReadClient } from '../adt/I18nReadApi.js';
import { createBoundaryCheckClient } from '../adt/BoundaryCheckApi.js';
import { createTransactionReadClient } from '../adt/TransactionReadApi.js';
import { createInstallDiagnosticsClient } from '../adt/InstallDiagnosticsApi.js';
import { createKnowledgeQueriesClient } from '../adt/KnowledgeQueriesApi.js';
import { createClusterReadClient } from '../adt/ClusterReadApi.js';
import { createTransportHistoryClient } from '../adt/TransportHistoryApi.js';
import { createTransportImportStatusClient } from '../adt/index.js';
import { createImpactAnalysisClient } from '../adt/ImpactAnalysisApi.js';
import { createLoadGraphClient } from '../adt/LoadGraphApi.js';
import { createWhereUsedConfigClient } from '../adt/WhereUsedConfigApi.js';
import { createSourceGrepClient } from '../adt/SourceGrepApi.js';
import { createUsageExamplesClient } from '../adt/UsageExamplesApi.js';
import { ContextAnalysisHandlers } from '../handlers/ContextAnalysisHandlers.js';
import { Ui5Handlers } from '../handlers/Ui5Handlers.js';
import { SpoolJobHandlers } from '../handlers/SpoolJobHandlers.js';
import { AmdpDiscoveryHandlers } from '../handlers/AmdpDiscoveryHandlers.js';
import { MessageClassReadHandlers } from '../handlers/MessageClassReadHandlers.js';
import { RevisionSourceHandlers } from '../handlers/RevisionSourceHandlers.js';
import { I18nReadHandlers } from '../handlers/I18nReadHandlers.js';
import { BoundaryCheckHandlers } from '../handlers/BoundaryCheckHandlers.js';
import { TransactionReadHandlers } from '../handlers/TransactionReadHandlers.js';
import { InstallDiagnosticsHandlers } from '../handlers/InstallDiagnosticsHandlers.js';
import { KnowledgeQueriesHandlers } from '../handlers/KnowledgeQueriesHandlers.js';
import { TransportHistoryHandlers } from '../handlers/TransportHistoryHandlers.js';
import { TransportImportStatusHandlers } from '../handlers/TransportImportStatusHandlers.js';
import { TransportScopeHandlers } from '../handlers/TransportScopeHandlers.js';
import { LoadGraphHandlers } from '../handlers/LoadGraphHandlers.js';
import { WhereUsedConfigHandlers } from '../handlers/WhereUsedConfigHandlers.js';
import { UsageExamplesHandlers } from '../handlers/UsageExamplesHandlers.js';

type ReadClient = Pick<ADTClient, 'searchObject' | 'objectStructure' | 'getObjectSource' | 'revisions' | 'runQuery' | 'httpClient'>;

export function createReadHandlers(client: ReadClient, parallelReads: boolean, spoolJob: SpoolJobClient) {
  const runSql = async (sql: string, limit: number) => {
    const result = await client.runQuery(sql, limit, true);
    return { values: result?.values ?? [] };
  };
  const fetchSource = createSourceFetcher(client, true);
  return {
    contextAnalysis: new ContextAnalysisHandlers(createContextAnalysisClient(client, parallelReads)),
    ui5: new Ui5Handlers(createUi5FilestoreClient(client.httpClient)),
    spoolJob: new SpoolJobHandlers(spoolJob),
    amdpDiscovery: new AmdpDiscoveryHandlers(createAmdpDiscoveryClient(client.httpClient)),
    messageClass: new MessageClassReadHandlers(createMessageClassReadClient(client.httpClient)),
    revisionSource: new RevisionSourceHandlers(createRevisionSourceClient(client)),
    i18n: new I18nReadHandlers(createI18nReadClient(client)),
    boundaryCheck: new BoundaryCheckHandlers(createBoundaryCheckClient(client, parallelReads)),
    transaction: new TransactionReadHandlers(createTransactionReadClient(client)),
    installDiagnostics: new InstallDiagnosticsHandlers(createInstallDiagnosticsClient({
      searchObject: (query, objType, max) => client.searchObject(query, objType, max),
      runQuery: (query, limit, decode) => client.runQuery(query, limit, decode),
      requestGitRepos: () => client.httpClient.request('/sap/bc/adt/abapgit/repos', {
        method: 'GET', headers: { Accept: 'application/abapgit.adt.repos.v2+xml' }
      }),
      requestApcService: () => client.httpClient.request('/sap/bc/apc/sap/zadt_vsp', {
        method: 'GET', headers: { Accept: 'application/json' }
      })
    })),
    knowledgeQueries: new KnowledgeQueriesHandlers(createKnowledgeQueriesClient(client), createClusterReadClient(client)),
    transportHistory: new TransportHistoryHandlers(createTransportHistoryClient(client), createImpactAnalysisClient(client)),
    transportImportStatus: new TransportImportStatusHandlers(createTransportImportStatusClient(client,
      process.env.SAP_MCP_WORKER_SYSTEM ? { systemAlias: process.env.SAP_MCP_WORKER_SYSTEM } : undefined)),
    transportScope: new TransportScopeHandlers(async (sql, limit) => (await client.runQuery(sql, limit, true)) ?? {}, parallelReads),
    loadGraph: new LoadGraphHandlers(createLoadGraphClient(client, parallelReads)),
    whereUsedConfig: new WhereUsedConfigHandlers(createWhereUsedConfigClient({
      parallelReads, runSql,
      grepObjects: input => createSourceGrepClient(client.httpClient).grepObjects(input)
    })),
    usageExamples: new UsageExamplesHandlers(createUsageExamplesClient({
      parallelReads, runSql,
      readSource: input => fetchSource(input.objectType as SourceKind, input.objectName)
    }))
  };
}
