import { Logger } from '@n8n/backend-common';
import { TelemetryProxy } from '@n8n/backend-services';
import { Time } from '@n8n/constants';
import { clusterTarget, intervalFromSeconds, SystemTask } from '@n8n/decorators';
import type { SystemTaskSchedule } from '@n8n/decorators';
import { TELEMETRY_EVENT } from '@n8n/telemetry';
import { getErrorMessage } from '@n8n/utils/errors/get-error-message';
import { randomUUID } from 'node:crypto';

import { AgentCollectionsSnapshotService } from './agent-collections-snapshot.service';
import { AgentKnowledgeSnapshotService } from './agent-knowledge-snapshot.service';

/**
 * Sends the "Agent knowledge snapshot" telemetry event: how many published
 * agents use knowledge files or vector stores. It also sends the rows of the
 * collections snapshot events. The agents module registers this task only
 * when telemetry is on.
 */
@SystemTask()
export class AgentKnowledgeSnapshotTask implements SystemTask {
	readonly name = 'agent-knowledge-snapshot';

	private readonly logger: Logger;

	// The data is read weekly, so one snapshot a day is enough.
	readonly schedule: SystemTaskSchedule = intervalFromSeconds(Time.days.toSeconds);

	// Same delivery rules as `telemetry-pulse`: the event describes the whole instance.
	readonly target = clusterTarget({
		scheduler: {
			/** A repeat sends the same counts twice. */
			retryOnFailure: false,
			/** A late snapshot still describes the instance correctly. */
			missedAfterSeconds: Time.hours.toSeconds,
			/** An outage past the grace still sends one catch-up snapshot. */
			catchUp: true,
		},
	});

	constructor(
		private readonly snapshotService: AgentKnowledgeSnapshotService,
		private readonly collectionsSnapshotService: AgentCollectionsSnapshotService,
		private readonly telemetry: TelemetryProxy,
		logger: Logger,
	) {
		this.logger = logger.scoped('agents');
	}

	async run(signal: AbortSignal): Promise<void> {
		// The two snapshots are independent, so a failure of the first must not block the second.
		try {
			await this.sendKnowledgeSnapshot(signal);
		} catch (error) {
			this.logger.warn('Failed to send the agent knowledge snapshot', {
				error: getErrorMessage(error),
			});
		}
		if (signal.aborted) return;

		await this.sendCollectionsSnapshot(signal);
	}

	private async sendKnowledgeSnapshot(signal: AbortSignal): Promise<void> {
		const snapshot = await this.snapshotService.collect(signal);

		// Make sure an aborted run sends no partial counts, so it cannot overlap with the next run.
		if (signal.aborted) {
			return;
		}

		// An instance without published agents adds nothing to the ratio, so it sends no row.
		if (snapshot.published_agent_count === 0) {
			return;
		}

		this.telemetry.track(TELEMETRY_EVENT.AGENTS.AGENT_KNOWLEDGE_SNAPSHOT, snapshot);
	}

	private async sendCollectionsSnapshot(signal: AbortSignal): Promise<void> {
		const { instance, collections, agents } = await this.collectionsSnapshotService.collect(signal);

		if (signal.aborted) {
			return;
		}

		// One id joins the rows of this run. Each event stays under the size limit of the backend.
		const snapshot_id = randomUUID();

		for (const collection of collections) {
			this.telemetry.track(TELEMETRY_EVENT.AGENTS.KNOWLEDGE_COLLECTION_STATE_SNAPSHOT, {
				snapshot_id,
				...collection,
			});
		}

		if (instance) {
			this.telemetry.track(TELEMETRY_EVENT.AGENTS.KNOWLEDGE_COLLECTIONS_SNAPSHOT, {
				snapshot_id,
				...instance,
			});
		}

		for (const agent of agents) {
			this.telemetry.track(TELEMETRY_EVENT.AGENTS.AGENT_KNOWLEDGE_STATE_SNAPSHOT, {
				snapshot_id,
				...agent,
			});
		}
	}
}
