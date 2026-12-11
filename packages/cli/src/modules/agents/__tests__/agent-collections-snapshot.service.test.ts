import { mock } from 'vitest-mock-extended';

import { makeKnowledgeAvailabilityService } from '@/modules/knowledge/__tests__/test-utils/knowledge-availability.service';
import type { KnowledgeCollectionRepository } from '@/modules/knowledge/repositories/knowledge-collection.repository';
import type {
	KnowledgeFileRepository,
	KnowledgeFileTotals,
} from '@/modules/knowledge/repositories/knowledge-file.repository';

import { AgentCollectionsSnapshotService } from '../agent-collections-snapshot.service';
import type { AgentRepository, AgentVectorStoreCount } from '../repositories/agent.repository';

type CollectionPage = Awaited<ReturnType<KnowledgeCollectionRepository['findSharedSnapshotPage']>>;

describe('AgentCollectionsSnapshotService', () => {
	function makeService({
		collectionPages = [],
		agentPages = [],
		collectionFileTotals = {},
		collectionAgentCounts = {},
		agentFileTotals = {},
		agentCollectionCounts = {},
		isKnowledgeActive = true,
		collectionsFlag = false,
	}: {
		collectionPages?: CollectionPage[];
		agentPages?: AgentVectorStoreCount[][];
		collectionFileTotals?: Record<string, { fileCount: number; totalFileSizeBytes: number }>;
		collectionAgentCounts?: Record<string, { agentCount: number; publishedAgentCount: number }>;
		agentFileTotals?: Record<string, KnowledgeFileTotals>;
		agentCollectionCounts?: Record<string, number>;
		isKnowledgeActive?: boolean;
		collectionsFlag?: boolean;
	} = {}) {
		const agentRepository = mock<AgentRepository>();
		const knowledgeFileRepository = mock<KnowledgeFileRepository>();
		const knowledgeCollectionRepository = mock<KnowledgeCollectionRepository>();

		for (const page of collectionPages) {
			knowledgeCollectionRepository.findSharedSnapshotPage.mockResolvedValueOnce(page);
		}
		knowledgeCollectionRepository.findSharedSnapshotPage.mockResolvedValue([]);

		for (const page of agentPages) {
			agentRepository.findUnarchivedVectorStoreCountsPage.mockResolvedValueOnce(page);
		}
		agentRepository.findUnarchivedVectorStoreCountsPage.mockResolvedValue([]);

		knowledgeCollectionRepository.findFileTotals.mockImplementation(
			async (ids) =>
				new Map(
					ids.filter((id) => collectionFileTotals[id]).map((id) => [id, collectionFileTotals[id]]),
				),
		);
		agentRepository.countUnarchivedAndPublishedByKnowledgeCollection.mockImplementation(
			async (ids) =>
				new Map(
					ids
						.filter((id) => collectionAgentCounts[id])
						.map((id) => [id, collectionAgentCounts[id]]),
				),
		);
		knowledgeFileRepository.getKnowledgeTotalsByAgentIds.mockImplementation(
			async (ids) =>
				new Map(ids.filter((id) => agentFileTotals[id]).map((id) => [id, agentFileTotals[id]])),
		);
		knowledgeCollectionRepository.countByAgentIds.mockImplementation(
			async (ids) =>
				new Map(
					ids
						.filter((id) => agentCollectionCounts[id] !== undefined)
						.map((id) => [id, agentCollectionCounts[id]]),
				),
		);

		return {
			service: new AgentCollectionsSnapshotService(
				agentRepository,
				knowledgeFileRepository,
				knowledgeCollectionRepository,
				makeKnowledgeAvailabilityService({ isKnowledgeActive, collectionsFlag }),
			),
			agentRepository,
			knowledgeFileRepository,
			knowledgeCollectionRepository,
		};
	}

	const collection = (id: string, hasDescription = true) => ({
		id,
		projectId: `project-${id}`,
		hasDescription,
	});

	describe('collections', () => {
		it('builds one row for each collection', async () => {
			const { service } = makeService({
				collectionPages: [[collection('c1'), collection('c2', false)]],
				collectionFileTotals: { c1: { fileCount: 3, totalFileSizeBytes: 300 } },
				collectionAgentCounts: { c1: { agentCount: 2, publishedAgentCount: 1 } },
			});

			const { collections } = await service.collect();

			expect(collections).toEqual([
				{
					collection_id: 'c1',
					project_id: 'project-c1',
					file_count: 3,
					total_bytes: 300,
					has_description: true,
					agent_count: 2,
					published_agent_count: 1,
				},
				{
					collection_id: 'c2',
					project_id: 'project-c2',
					file_count: 0,
					total_bytes: 0,
					has_description: false,
					agent_count: 0,
					published_agent_count: 0,
				},
			]);
		});

		it('reads two pages of collections', async () => {
			const firstPage = Array.from({ length: 500 }, (_, i) => collection(`a${i}`));
			const { service, knowledgeCollectionRepository } = makeService({
				collectionPages: [firstPage, [collection('b1')]],
			});

			const { collections } = await service.collect();

			expect(collections).toHaveLength(501);
			expect(knowledgeCollectionRepository.findSharedSnapshotPage).toHaveBeenNthCalledWith(
				2,
				'a499',
				500,
				{},
			);
		});

		it('stops reading pages when the signal aborts', async () => {
			const firstPage = Array.from({ length: 500 }, (_, i) => collection(`a${i}`));
			const { service, knowledgeCollectionRepository } = makeService({
				collectionPages: [firstPage, [collection('b1')]],
			});
			const abortController = new AbortController();
			abortController.abort();

			const { collections } = await service.collect(abortController.signal);

			expect(collections).toHaveLength(500);
			expect(knowledgeCollectionRepository.findSharedSnapshotPage).toHaveBeenCalledTimes(1);
		});
	});

	describe('instance row', () => {
		const withOneCollection = {
			collectionPages: [[collection('c1'), collection('c2')]],
			collectionFileTotals: {
				c1: { fileCount: 3, totalFileSizeBytes: 300 },
				c2: { fileCount: 1, totalFileSizeBytes: 50 },
			},
		};

		it('sums the totals of the collections', async () => {
			const { service } = makeService({ ...withOneCollection, collectionsFlag: true });

			const { instance } = await service.collect();

			expect(instance).toEqual({
				collections_enabled: true,
				collection_count: 2,
				collection_file_count: 4,
				collection_total_bytes: 350,
			});
		});

		it('is sent when collections are enabled and there are none', async () => {
			const { service } = makeService({ collectionsFlag: true });

			expect((await service.collect()).instance).toEqual({
				collections_enabled: true,
				collection_count: 0,
				collection_file_count: 0,
				collection_total_bytes: 0,
			});
		});

		it('is sent when collections are disabled and there are some', async () => {
			const { service } = makeService({ ...withOneCollection, collectionsFlag: false });

			expect((await service.collect()).instance).toEqual(
				expect.objectContaining({ collections_enabled: false, collection_count: 2 }),
			);
		});

		it('is not sent when collections are disabled and there are none', async () => {
			const { service } = makeService({ collectionsFlag: false });

			expect((await service.collect()).instance).toBeUndefined();
		});
	});

	describe('agent rows', () => {
		it('leaves out an agent without knowledge', async () => {
			const { service } = makeService({
				agentPages: [[{ agentId: 'none', published: true, vectorStoreCount: 0 }]],
			});

			expect((await service.collect()).agents).toEqual([]);
		});

		it.each<
			[
				string,
				{ vectorStoreCount: number },
				Record<string, KnowledgeFileTotals>,
				Record<string, number>,
			]
		>([
			['a vector store', { vectorStoreCount: 2 }, {}, {}],
			['own files', { vectorStoreCount: 0 }, { a: { fileCount: 1, totalBytes: 10 } }, {}],
			['a collection', { vectorStoreCount: 0 }, {}, { a: 1 }],
		])('sends a row for an agent with only %s', async (_, agent, fileTotals, collectionCounts) => {
			const { service } = makeService({
				agentPages: [[{ agentId: 'a', published: false, ...agent }]],
				agentFileTotals: fileTotals,
				agentCollectionCounts: collectionCounts,
			});

			const { agents } = await service.collect();

			expect(agents).toHaveLength(1);
			expect(agents[0]).toEqual({
				agent_id: 'a',
				published: false,
				collection_count: collectionCounts.a ?? 0,
				own_file_count: fileTotals.a?.fileCount ?? 0,
				own_file_bytes: fileTotals.a?.totalBytes ?? 0,
				own_vector_store_count: agent.vectorStoreCount,
			});
		});

		it('reads two pages of agents', async () => {
			const firstPage = Array.from({ length: 500 }, (_, i) => ({
				agentId: `a${i}`,
				published: true,
				vectorStoreCount: 1,
			}));
			const { service, agentRepository } = makeService({
				agentPages: [firstPage, [{ agentId: 'b1', published: true, vectorStoreCount: 1 }]],
			});

			const { agents } = await service.collect();

			expect(agents).toHaveLength(501);
			expect(agentRepository.findUnarchivedVectorStoreCountsPage).toHaveBeenNthCalledWith(
				2,
				'a499',
				500,
			);
		});

		it('stops reading pages when the signal aborts', async () => {
			const firstPage = Array.from({ length: 500 }, (_, i) => ({
				agentId: `a${i}`,
				published: true,
				vectorStoreCount: 1,
			}));
			const { service, agentRepository } = makeService({
				agentPages: [firstPage, [{ agentId: 'b1', published: true, vectorStoreCount: 1 }]],
			});
			const abortController = new AbortController();
			abortController.abort();

			await service.collect(abortController.signal);

			expect(agentRepository.findUnarchivedVectorStoreCountsPage).toHaveBeenCalledTimes(1);
		});
	});

	describe('with the knowledge module off', () => {
		it('sends no collection rows and no instance row, and counts only vector stores', async () => {
			const { service, knowledgeCollectionRepository, knowledgeFileRepository } = makeService({
				isKnowledgeActive: false,
				collectionsFlag: true,
				collectionPages: [[collection('c1')]],
				agentPages: [
					[
						{ agentId: 'vs', published: true, vectorStoreCount: 1 },
						{ agentId: 'files', published: true, vectorStoreCount: 0 },
					],
				],
				agentFileTotals: { files: { fileCount: 2, totalBytes: 20 } },
				agentCollectionCounts: { files: 1 },
			});

			const snapshot = await service.collect();

			expect(snapshot.collections).toEqual([]);
			expect(snapshot.instance).toBeUndefined();
			expect(snapshot.agents).toEqual([
				{
					agent_id: 'vs',
					published: true,
					collection_count: 0,
					own_file_count: 0,
					own_file_bytes: 0,
					own_vector_store_count: 1,
				},
			]);
			expect(knowledgeCollectionRepository.findSharedSnapshotPage).not.toHaveBeenCalled();
			expect(knowledgeFileRepository.getKnowledgeTotalsByAgentIds).not.toHaveBeenCalled();
		});
	});
});
