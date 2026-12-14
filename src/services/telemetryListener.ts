import { EventHubConsumerClient } from "@azure/event-hubs";
import type { Container } from "@azure/cosmos";
import { initCosmosContainer } from "../db/initCosmosContainer.js";
import { CONFIG } from "../config/config.js";
import type { TelemetryMessage } from "../type.js";
import { sendPrintCompletedEmail, sendPrintFailedEmail } from "./alertMailService.js";
import {
    clearPrinterStatusError,
    DEFAULT_DEVICE_ID,
    patchCachedPrinterStatus
} from "./printerStatusCache.js";
import { invalidateMetricsCache } from "./metricsCache.js";
import { normalizeUtcIso } from "../helpers/normalizeUtcIso.js";


export class TelemetryListener {
    private consumerClient: EventHubConsumerClient
    private container: Container
    private isRunning: boolean = false

    constructor(eventHubConnectionString: string){
        this.consumerClient = new EventHubConsumerClient(
            '$Default',
            eventHubConnectionString
        )

        this.container = initCosmosContainer(
            CONFIG.COSMOS_ENDPOINT,
            CONFIG.COSMOS_KEY
        )
        
        console.log('Telemetry Listener initialized')
    }

    async start(): Promise<void> {
        if (this.isRunning){
            console.log('Telemetry Listener is already running')
            return
        }

        this.isRunning = true
        console.log('Starting telemetry listener')

        try {
            const subscription = this.consumerClient.subscribe({
                processEvents: async (events, context) => {
                    for (const event of events) {
                        await this.handleTelemetryMessage(event.body)
                    }
                },
                processError: async (error, context) => {
                    console.error(
                        `Error from partition ${context.partitionId}: ${error.message}`
                    )
                }
            })
            console.log('Telemetry Listener started successfully')

            await new Promise(() => {})
        } catch(err){
            console.error('Error starting telemetry listener: ', err)
            this.isRunning = false
            throw err
        }
    }

    private async handleTelemetryMessage(
        message: TelemetryMessage
    ): Promise<void> {
        try {
            const deviceId = message.deviceId || DEFAULT_DEVICE_ID
            console.log(
                `Received telemetry: ${message.event} from ${deviceId}`
            )

            switch (message.event) {
                case 'print_started':
                    patchCachedPrinterStatus(deviceId, {
                        isPrinting: true,
                        isConnected: true,
                        isConnecting: false,
                        printerState: 'Printing',
                        currentJobId: message.jobId ?? null,
                        currentFileId: message.fileId ?? null,
                        progress: 0,
                    })
                    await this.handlePrintStarted(message)
                    break
                
                case 'print_progress':
                    patchCachedPrinterStatus(deviceId, {
                        isPrinting: true,
                        isConnected: true,
                        isConnecting: false,
                        printerState: message.state || 'Printing',
                        ...(message.jobId ? { currentJobId: message.jobId } : {}),
                        ...(message.fileId ? { currentFileId: message.fileId } : {}),
                        ...(typeof message.progress === 'number' ? { progress: message.progress } : {}),
                    })
                    await this.handlePrintProgress(message)
                    break
                
                case 'print_completed':
                    patchCachedPrinterStatus(deviceId, {
                        isPrinting: false,
                        isConnected: true,
                        printerState: 'Operational',
                        currentJobId: null,
                        currentFileId: null,
                        progress: 100,
                    })
                    await this.handlePrintCompleted(message)
                    break

                case 'print_failed':
                    patchCachedPrinterStatus(deviceId, {
                        isPrinting: false,
                        currentJobId: null,
                        currentFileId: null,
                    })
                    await this.handlePrintFailed(message)
                    break

                case 'print_cancelled':
                    patchCachedPrinterStatus(deviceId, {
                        isPrinting: false,
                        printerState: 'Operational',
                        currentJobId: null,
                        currentFileId: null,
                    })
                    await this.handlePrintCancelled(message)
                    break

                case 'agent_started':
                    clearPrinterStatusError(deviceId)
                    console.log(`✓ Agent ${deviceId} started`)
                    break

                case 'agent_stopped':
                    console.log(`⚠ Agent ${deviceId} stopped`)
                    break

                default:
                    console.log(`Unknown event type: ${message.event}`)
            }
        } catch (err) {
            console.error('Error handling telemetry message: ', err)
        }
    }

    private async handlePrintStarted(
        message: TelemetryMessage
    ): Promise<void> {
        if(!message.jobId) return

        try {
            const { resource: job } = await this.container
                .item(message.jobId, message.jobId)
                .read()

            if(job) {
                const nowIso = new Date().toISOString()
                job.status = 'printing'
                job.startedAt = normalizeUtcIso(message.timestamp, nowIso)
                job.deviceId = message.deviceId
                job.lastTelemetryAt = nowIso
                job.lastProgressChangedAt = nowIso
                job.isStalled = false
                job.stalledAt = undefined
                job.stallReason = undefined
                job.stallDetails = undefined
                job.stallAlertSentAt = undefined

                await this.container
                    .item(message.jobId, message.jobId)
                    .replace(job)
                invalidateMetricsCache()
                
                console.log(`Job ${message.jobId} status updated to printing`)
            }
        } catch (err) {
            console.error(`Error updating job ${message.jobId}: `, err)
        }
    }

    private async handlePrintProgress(
        message: TelemetryMessage
    ): Promise<void> {
        if(!message.jobId) return

        try {
            const { resource: job } = await this.container
                .item(message.jobId, message.jobId)
                .read()
            
            if(job) {
                const nowIso = new Date().toISOString()
                const previousProgress = typeof job.progress === 'number' ? job.progress : 0
                const nextProgress = typeof message.progress === 'number' ? message.progress : 0
                const progressChanged = Math.abs(nextProgress - previousProgress) >= 0.01

                job.progress = nextProgress
                job.printTime = message.printTime || 0
                job.printTimeLeft = message.printTimeLeft || 0
                job.lastUpdatedAt = normalizeUtcIso(message.timestamp, nowIso)
                job.lastTelemetryAt = nowIso

                if (progressChanged || !job.lastProgressChangedAt) {
                    job.lastProgressChangedAt = nowIso
                }

                if (progressChanged && job.isStalled) {
                    job.isStalled = false
                    job.stalledAt = undefined
                    job.stallReason = undefined
                    job.stallDetails = undefined
                    job.stallAlertSentAt = undefined
                    console.log(`Job ${message.jobId} progress resumed (${nextProgress.toFixed(1)}%), cleared stall flag`)
                }

                await this.container
                    .item(message.jobId, message.jobId)
                    .replace(job)

                console.log(
                    `Job ${message.jobId} progress: ${message.progress?.toFixed(1)}%`
                )
            }
        } catch (err) {
            console.error(`Error updating progress for job ${message.jobId}:`, err)
        }
    }

    private async handlePrintCompleted(
        message: TelemetryMessage
    ): Promise<void> {
        if (!message.jobId) return

        try {
            const { resource: job } = await this.container
                .item(message.jobId, message.jobId)
                .read()

            if (job) {
                const shouldSendEmail = !job.completionEmailSentAt
                const nowIso = new Date().toISOString()

                job.status = 'completed'
                job.completedAt = normalizeUtcIso(message.timestamp, nowIso)
                job.printDuration = message.printDuration || 0
                job.progress = 100
                job.isStalled = false
                job.stalledAt = undefined
                job.stallReason = undefined
                job.stallDetails = undefined
                if (shouldSendEmail) {
                    job.completionEmailSentAt = nowIso
                }

                await this.container
                    .item(message.jobId, message.jobId)
                    .replace(job)
                invalidateMetricsCache()

                console.log(`Job ${message.jobId} completed successfully`)

                if (shouldSendEmail) {
                    try {
                        await sendPrintCompletedEmail({
                            jobId: message.jobId,
                            fileName: job.originalFileName || job.fileId,
                            userEmail: job.userEmail,
                            printDuration: job.printDuration,
                            completedAt: job.completedAt,
                        })
                    } catch (mailErr) {
                        console.error(`Error sending completion email for job ${message.jobId}:`, mailErr)
                    }
                }
            }
        } catch (err) {
            console.error(`Error marking job ${message.jobId} as completed:`, err)
        }
    }

    private async handlePrintFailed(
        message: TelemetryMessage
    ): Promise<void> {
        if(!message.jobId) return

        try {
            const { resource: job } = await this.container
                .item(message.jobId, message.jobId)
                .read()

            if (job) {
                const shouldSendEmail = !job.failureEmailSentAt
                const nowIso = new Date().toISOString()
                const lastProgress = typeof job.progress === 'number' ? job.progress : 0

                job.status = 'failed'
                job.failedAt = normalizeUtcIso(message.timestamp, nowIso)
                job.failureReason = message.reason || 'Unknown error'
                job.isStalled = false
                job.stalledAt = undefined
                job.stallReason = undefined
                job.stallDetails = undefined
                if (shouldSendEmail) {
                    job.failureEmailSentAt = nowIso
                }

                await this.container
                    .item(message.jobId, message.jobId)
                    .replace(job)
                invalidateMetricsCache()

                console.log(`Job ${message.jobId} failed: ${message.reason}`)

                if (shouldSendEmail) {
                    try {
                        await sendPrintFailedEmail({
                            jobId: message.jobId,
                            fileName: job.originalFileName || job.fileId,
                            userEmail: job.userEmail,
                            reason: job.failureReason,
                            progress: lastProgress,
                            failedAt: job.failedAt,
                        })
                    } catch (mailErr) {
                        console.error(`Error sending failure email for job ${message.jobId}:`, mailErr)
                    }
                }
            }
        } catch (err) {
            console.error(`Error marking job ${message.jobId} as failed:`, err)
        }
    }

    private async handlePrintCancelled(
        message: TelemetryMessage
    ): Promise<void> {
        if(!message.jobId) return

        try {
            const { resource: job } = await this.container
                .item(message.jobId, message.jobId)
                .read()

            if (job) {
                job.status = 'cancelled'
                job.cancelledAt = normalizeUtcIso(message.timestamp)
                job.isStalled = false
                job.stalledAt = undefined
                job.stallReason = undefined
                job.stallDetails = undefined

                await this.container
                    .item(message.jobId, message.jobId)
                    .replace(job)
                invalidateMetricsCache()

                console.log(`⚠ Job ${message.jobId} cancelled`)
            }
        } catch (err) {
            console.error(`Error marking job ${message.jobId} as cancelled:`, err)
        }
    }

    async stop(): Promise<void> {
        if(!this.isRunning) return

        console.log('Stopping telemetry listener...')
        await this.consumerClient.close()
        this.isRunning = false
        console.log('Telemetry Listener stopped')
    }
}