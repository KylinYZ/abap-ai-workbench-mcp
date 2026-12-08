import { AsyncResource } from 'node:async_hooks';

export class StatelessConcurrencyLimiter {
  private active = 0;
  private successful = 0;
  private effective: number;
  private readonly queue: Array<() => void> = [];

  constructor(private readonly maximum: number) {
    this.effective = maximum;
  }

  get concurrency(): number {
    return this.effective;
  }

  run<T>(operation: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.queue.push(AsyncResource.bind(() => {
        this.active++;
        void this.execute(operation).then(resolve, reject);
      }));
      this.drain();
    });
  }

  private async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      const result = await operation();
      if (++this.successful === 8) {
        this.effective = Math.min(this.maximum, this.effective + 1);
        this.successful = 0;
      }
      return result;
    } catch (error) {
      this.successful = 0;
      const status = error as { status?: number; response?: { status?: number }; code?: number; err?: number } | undefined;
      const code = status?.status ?? status?.response?.status ?? status?.err ?? status?.code;
      if (code === 429 || code === 503) {
        this.effective = Math.max(Math.min(2, this.maximum), Math.floor(this.effective / 2));
      }
      throw error;
    } finally {
      this.active--;
      this.drain();
    }
  }

  private drain(): void {
    while (this.active < this.effective && this.queue.length) this.queue.shift()?.();
  }
}
