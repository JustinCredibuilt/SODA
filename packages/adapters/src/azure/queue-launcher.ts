import { QueueClient, QueueServiceClient } from "@azure/storage-queue";
import type { TokenCredential } from "@azure/identity";
import type { ScanLauncher, ScanRequestMessage } from "@soda/core";

export interface AzureQueueLauncherOptions {
  endpoint?: string; // https://<account>.queue.core.windows.net
  credential?: TokenCredential;
  connectionString?: string; // dev/test (Azurite) only
  queue: string; // scan-requests
  createQueue?: boolean;
  /** Seconds a received message stays hidden before it could be received again. */
  visibilityTimeout?: number;
}

/**
 * Scan requests on an Azure Storage Queue. The app only needs Message Sender;
 * the queue-triggered scanner job receives and deletes. Messages are base64 JSON.
 */
export class AzureQueueLauncher implements ScanLauncher {
  private readonly q: QueueClient;
  private ready: Promise<void> | null = null;

  constructor(private readonly o: AzureQueueLauncherOptions) {
    this.q = o.connectionString
      ? QueueServiceClient.fromConnectionString(o.connectionString).getQueueClient(o.queue)
      : new QueueClient(`${o.endpoint!.replace(/\/$/, "")}/${o.queue}`, o.credential!);
  }

  private async init() {
    if (!this.o.createQueue) return;
    this.ready ??= this.q.createIfNotExists().then(() => undefined);
    await this.ready;
  }

  async send(message: ScanRequestMessage): Promise<void> {
    await this.init();
    await this.q.sendMessage(Buffer.from(JSON.stringify(message)).toString("base64"));
  }

  async receive(): Promise<{ message: unknown; ack: () => Promise<void> } | null> {
    await this.init();
    const res = await this.q.receiveMessages({ numberOfMessages: 1, visibilityTimeout: this.o.visibilityTimeout ?? 600 });
    const m = res.receivedMessageItems[0];
    if (!m) return null;
    let message: unknown;
    try {
      message = JSON.parse(Buffer.from(m.messageText, "base64").toString("utf8"));
    } catch {
      message = { invalid: m.messageText.slice(0, 200) };
    }
    return { message, ack: async () => void (await this.q.deleteMessage(m.messageId, m.popReceipt)) };
  }
}
