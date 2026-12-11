import { Service } from '@n8n/di';

import { KnowledgeAvailabilityService } from '@/modules/knowledge/knowledge-availability.service';
import { KnowledgeCollectionRepository } from '@/modules/knowledge/repositories/knowledge-collection.repository';
import {
	KnowledgeFileRepository,
	type KnowledgeFileTotals,
} from '@/modules/knowledge/repositories/knowledge-file.repository';

import { AgentRepository, type AgentVectorStoreCount } from './repositories/agent.repository';

const PAGE_SIZE = 500;

export interface CollectionsInstanceRow {
	collections_enabled: boolean;
	collection_count: number;
	collection_file_count: number;
	collection_total_bytes: number;
}

export interface CollectionRow {
	collection_id: string;
	project_id: string;
	file_count: number;
	total_bytes: number;
	has_description: boolean;
	agent_count: number;
	published_agent_count: number;
}

export interface AgentKnowledgeStateRow {
	agent_id: string;
	published: boolean;
	collection_count: number;
	own_file_count: number;
	own_file_bytes: number;
	own_vector_store_count: number;
}

/** The rows have no `snapshot_id`. The task adds it. */
export interface CollectionsSnapshot {
	instance: CollectionsInstanceRow | undefined;
	collections: CollectionRow[];
	agents: AgentKnowledgeStateRow[];
}

/** Counts the shared collections of this instance and the knowledge of each agent. */
@Service()
export class AgentCollectionsSnapshotService {
	constructor(
		private readonly agentRepository: AgentRepository,
		private readonly knowledgeFileRepository: KnowledgeFileRepository,
		private readonly knowledgeCollectionRepository: KnowledgeCollectionRepository,
		private readonly knowledgeAvailabilityService: KnowledgeAvailabilityService,
	) {}

	/** Stops reading pages once `signal` aborts. The rows are then incomplete. */
	async collect(signal?: AbortSignal): Promise<CollectionsSnapshot> {
		// With the knowledge module off, its tables are not reachable.
		const isModuleActive = this.knowledgeAvailabilityService.isModuleActive();
		const collections = isModuleActive ? await this.collectCollections(signal) : [];
		const agents = await this.collectAgents(isModuleActive, signal);

		return {
			instance: await this.buildInstanceRow(collections),
			collections,
			agents,
		};
	}

	private async buildInstanceRow(
		collections: CollectionRow[],
	): Promise<CollectionsInstanceRow | undefined> {
		const collectionsEnabled = await this.knowledgeAvailabilityService.isCollectionsEnabled();

		if (!collectionsEnabled && collections.length === 0) {
			return undefined;
		}

		return {
			collections_enabled: collectionsEnabled,
			collection_count: collections.length,
			collection_file_count: sum(collections, (row) => row.file_count),
			collection_total_bytes: sum(collections, (row) => row.total_bytes),
		};
	}

	private async collectCollections(signal?: AbortSignal): Promise<CollectionRow[]> {
		const rows: CollectionRow[] = [];
		let afterId: string | null = null;
		let page: Awaited<ReturnType<KnowledgeCollectionRepository['findSharedSnapshotPage']>>;

		do {
			page = await this.knowledgeCollectionRepository.findSharedSnapshotPage(
				afterId,
				PAGE_SIZE,
				{},
			);

			if (page.length > 0) {
				const collectionIds = page.map((collection) => collection.id);
				const [fileTotals, agentCounts] = await Promise.all([
					this.knowledgeCollectionRepository.findFileTotals(collectionIds, {}),
					this.agentRepository.countUnarchivedAndPublishedByKnowledgeCollection(collectionIds),
				]);

				for (const collection of page) {
					const files = fileTotals.get(collection.id);
					const agents = agentCounts.get(collection.id);

					rows.push({
						collection_id: collection.id,
						project_id: collection.projectId,
						file_count: files?.fileCount ?? 0,
						total_bytes: files?.totalFileSizeBytes ?? 0,
						has_description: collection.hasDescription,
						agent_count: agents?.agentCount ?? 0,
						published_agent_count: agents?.publishedAgentCount ?? 0,
					});
				}

				afterId = page[page.length - 1].id;
			}
		} while (page.length === PAGE_SIZE && !signal?.aborted);

		return rows;
	}

	private async collectAgents(
		isModuleActive: boolean,
		signal?: AbortSignal,
	): Promise<AgentKnowledgeStateRow[]> {
		const rows: AgentKnowledgeStateRow[] = [];
		let afterId: string | null = null;
		let page: AgentVectorStoreCount[];

		do {
			page = await this.agentRepository.findUnarchivedVectorStoreCountsPage(afterId, PAGE_SIZE);

			if (page.length > 0) {
				const agentIds = page.map((agent) => agent.agentId);
				const [fileTotals, collectionCounts] = isModuleActive
					? await Promise.all([
							this.knowledgeFileRepository.getKnowledgeTotalsByAgentIds(agentIds, {}),
							this.knowledgeCollectionRepository.countByAgentIds(agentIds, {}),
						])
					: [new Map<string, KnowledgeFileTotals>(), new Map<string, number>()];

				for (const agent of page) {
					const files = fileTotals.get(agent.agentId);
					const row: AgentKnowledgeStateRow = {
						agent_id: agent.agentId,
						published: agent.published,
						collection_count: collectionCounts.get(agent.agentId) ?? 0,
						own_file_count: files?.fileCount ?? 0,
						own_file_bytes: files?.totalBytes ?? 0,
						own_vector_store_count: agent.vectorStoreCount,
					};

					if (
						row.own_file_count > 0 ||
						row.own_vector_store_count > 0 ||
						row.collection_count > 0
					) {
						rows.push(row);
					}
				}

				afterId = page[page.length - 1].agentId;
			}
		} while (page.length === PAGE_SIZE && !signal?.aborted);

		return rows;
	}
}

function sum<T>(items: T[], pick: (item: T) => number): number {
	return items.reduce((total, item) => total + pick(item), 0);
}
