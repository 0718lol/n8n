import type { Logger } from '@n8n/backend-common';
import type { TelemetryProxy } from '@n8n/backend-services';
import { TELEMETRY_EVENT } from '@n8n/telemetry';
import { mock } from 'vitest-mock-extended';

import type {
	AgentCollectionsSnapshotService,
	CollectionsSnapshot,
} from '../agent-collections-snapshot.service';
import type {
	AgentKnowledgeSnapshot,
	AgentKnowledgeSnapshotService,
} from '../agent-knowledge-snapshot.service';
import { AgentKnowledgeSnapshotTask } from '../agent-knowledge-snapshot.task';

describe('AgentKnowledgeSnapshotTask', () => {
	const snapshot: AgentKnowledgeSnapshot = {
		published_agent_count: 4,
		published_with_files_count: 2,
		published_with_vector_stores_count: 2,
		published_with_both_count: 1,
		knowledge_file_count: 3,
		knowledge_total_bytes: 350,
		vector_store_count: 3,
		vector_store_providers: { pinecone: 2, qdrant: 1 },
	};

	const collectionsSnapshot: CollectionsSnapshot = {
		instance: {
			collections_enabled: true,
			collection_count: 1,
			collection_file_count: 2,
			collection_total_bytes: 30,
		},
		collections: [
			{
				collection_id: 'c1',
				project_id: 'p1',
				file_count: 2,
				total_bytes: 30,
				has_description: true,
				agent_count: 1,
				published_agent_count: 1,
			},
		],
		agents: [
			{
				agent_id: 'a1',
				published: false,
				collection_count: 1,
				own_file_count: 0,
				own_file_bytes: 0,
				own_vector_store_count: 0,
			},
		],
	};

	function makeTask() {
		const snapshotService = mock<AgentKnowledgeSnapshotService>();
		const collectionsSnapshotService = mock<AgentCollectionsSnapshotService>();
		const telemetry = mock<TelemetryProxy>();
		const logger = mock<Logger>();
		logger.scoped.mockReturnValue(logger);
		snapshotService.collect.mockResolvedValue(snapshot);
		collectionsSnapshotService.collect.mockResolvedValue(collectionsSnapshot);

		return {
			task: new AgentKnowledgeSnapshotTask(
				snapshotService,
				collectionsSnapshotService,
				telemetry,
				logger,
			),
			snapshotService,
			collectionsSnapshotService,
			telemetry,
			logger,
		};
	}

	const { AGENTS } = TELEMETRY_EVENT;

	it('runs once a day on one main instance, without retries', () => {
		const ONE_DAY_SECONDS = 24 * 60 * 60;
		const ONE_HOUR_SECONDS = 60 * 60;

		const { task } = makeTask();

		expect(task.name).toBe('agent-knowledge-snapshot');
		expect(task.schedule).toEqual({ kind: 'interval', intervalSeconds: ONE_DAY_SECONDS });
		expect(task.target).toEqual(
			expect.objectContaining({
				scope: 'cluster',
				scheduler: { retryOnFailure: false, missedAfterSeconds: ONE_HOUR_SECONDS, catchUp: true },
			}),
		);
	});

	it('sends the snapshot', async () => {
		const { task, snapshotService, telemetry } = makeTask();
		const { signal } = new AbortController();

		await task.run(signal);

		expect(snapshotService.collect).toHaveBeenCalledWith(signal);
		expect(telemetry.track).toHaveBeenNthCalledWith(1, AGENTS.AGENT_KNOWLEDGE_SNAPSHOT, snapshot);
	});

	it('does not send partial counts when the run aborts during the collection', async () => {
		const { task, snapshotService, collectionsSnapshotService, telemetry } = makeTask();
		const abortController = new AbortController();
		snapshotService.collect.mockImplementation(async () => {
			abortController.abort();
			return snapshot;
		});
		collectionsSnapshotService.collect.mockImplementation(async () => collectionsSnapshot);

		await task.run(abortController.signal);

		expect(telemetry.track).not.toHaveBeenCalled();
	});

	it('does not send the existing event when the instance has no published agents', async () => {
		const { task, snapshotService, telemetry } = makeTask();
		snapshotService.collect.mockResolvedValue({
			...snapshot,
			published_agent_count: 0,
			published_with_files_count: 0,
			published_with_vector_stores_count: 0,
			published_with_both_count: 0,
			knowledge_file_count: 0,
			knowledge_total_bytes: 0,
			vector_store_count: 0,
			vector_store_providers: {},
		});

		await task.run(new AbortController().signal);

		expect(telemetry.track).not.toHaveBeenCalledWith(
			AGENTS.AGENT_KNOWLEDGE_SNAPSHOT,
			expect.anything(),
		);
		expect(telemetry.track).toHaveBeenCalledWith(
			AGENTS.KNOWLEDGE_COLLECTIONS_SNAPSHOT,
			expect.anything(),
		);
	});

	describe('collections snapshot events', () => {
		it('sends the collection, instance and agent rows with one snapshot id', async () => {
			const { task, telemetry } = makeTask();

			await task.run(new AbortController().signal);

			const calls = telemetry.track.mock.calls;
			const snapshotId = (calls[1][1] as { snapshot_id: string }).snapshot_id;

			expect(snapshotId).toEqual(expect.any(String));
			expect(calls.slice(1)).toEqual([
				[
					AGENTS.KNOWLEDGE_COLLECTION_STATE_SNAPSHOT,
					{ snapshot_id: snapshotId, ...collectionsSnapshot.collections[0] },
				],
				[
					AGENTS.KNOWLEDGE_COLLECTIONS_SNAPSHOT,
					{ snapshot_id: snapshotId, ...collectionsSnapshot.instance },
				],
				[
					AGENTS.AGENT_KNOWLEDGE_STATE_SNAPSHOT,
					{ snapshot_id: snapshotId, ...collectionsSnapshot.agents[0] },
				],
			]);
		});

		it('sends no instance row when the service returns none', async () => {
			const { task, collectionsSnapshotService, telemetry } = makeTask();
			collectionsSnapshotService.collect.mockResolvedValue({
				...collectionsSnapshot,
				instance: undefined,
			});

			await task.run(new AbortController().signal);

			expect(telemetry.track).not.toHaveBeenCalledWith(
				AGENTS.KNOWLEDGE_COLLECTIONS_SNAPSHOT,
				expect.anything(),
			);
		});

		it('sends no new event when the run aborts during the collection', async () => {
			const { task, collectionsSnapshotService, telemetry } = makeTask();
			const abortController = new AbortController();
			collectionsSnapshotService.collect.mockImplementation(async () => {
				abortController.abort();
				return collectionsSnapshot;
			});

			await task.run(abortController.signal);

			expect(telemetry.track).toHaveBeenCalledTimes(1);
			expect(telemetry.track).toHaveBeenCalledWith(AGENTS.AGENT_KNOWLEDGE_SNAPSHOT, snapshot);
		});

		it('skips the collections scan when the run aborts during the first snapshot', async () => {
			const { task, snapshotService, collectionsSnapshotService, telemetry } = makeTask();
			const abortController = new AbortController();
			snapshotService.collect.mockImplementation(async () => {
				abortController.abort();
				return snapshot;
			});

			await task.run(abortController.signal);

			expect(collectionsSnapshotService.collect).not.toHaveBeenCalled();
			expect(telemetry.track).not.toHaveBeenCalled();
		});

		it('sends the existing event before it collects the new rows', async () => {
			const { task, collectionsSnapshotService, telemetry } = makeTask();
			collectionsSnapshotService.collect.mockRejectedValue(new Error('read failed'));

			await expect(task.run(new AbortController().signal)).rejects.toThrow('read failed');

			expect(telemetry.track).toHaveBeenCalledWith(AGENTS.AGENT_KNOWLEDGE_SNAPSHOT, snapshot);
		});

		it('sends the collections rows and logs a warning when the first snapshot fails', async () => {
			const { task, snapshotService, telemetry, logger } = makeTask();
			snapshotService.collect.mockRejectedValue(new Error('count failed'));

			await task.run(new AbortController().signal);

			expect(logger.warn).toHaveBeenCalledWith(
				'Failed to send the agent knowledge snapshot',
				expect.objectContaining({ error: 'count failed' }),
			);
			expect(telemetry.track).not.toHaveBeenCalledWith(
				AGENTS.AGENT_KNOWLEDGE_SNAPSHOT,
				expect.anything(),
			);
			expect(telemetry.track).toHaveBeenCalledWith(
				AGENTS.KNOWLEDGE_COLLECTIONS_SNAPSHOT,
				expect.anything(),
			);
		});

		it('rejects when the collections snapshot fails', async () => {
			const { task, collectionsSnapshotService, logger } = makeTask();
			collectionsSnapshotService.collect.mockRejectedValue(new Error('read failed'));

			await expect(task.run(new AbortController().signal)).rejects.toThrow('read failed');

			expect(logger.warn).not.toHaveBeenCalled();
		});
	});
});
