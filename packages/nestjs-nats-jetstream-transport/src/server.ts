import { CustomTransportStrategy, Server } from '@nestjs/microservices';
import { BaseRpcContext } from '@nestjs/microservices/ctx-host/base-rpc.context';
import {
  Codec,
  connect,
  JetStreamManager,
  JSONCodec,
  JsMsg,
  NatsConnection,
  StreamInfo,
  SubscriptionOptions,
} from 'nats';

import { connectable, finalize, isObservable, Subject, throwError } from 'rxjs';
import { NATS_JETSTREAM_TRANSPORT } from './constants';
import { EventHandlerErrorOptions } from './interfaces/event-handler-error-options.interface';
import { NatsJetStreamServerOptions } from './interfaces/nats-jetstream-server-options.interface';
import { NatsContext, NatsJetStreamContext } from './nats-jetstream.context';
import { ConnectionStatus } from './utils/connection-status';
import { serverConsumerOptionsBuilder } from './utils/server-consumer-options-builder';

/** Processing hooks of Nest's `Server`. Nest 8–10 don't have them. */
type ProcessingHooks = {
  onProcessingStartHook?: (
    transportId: symbol,
    context: BaseRpcContext,
    done: () => Promise<unknown>,
  ) => unknown;
  onProcessingEndHook?: (transportId: symbol, context: BaseRpcContext) => void;
};

export class NatsJetStreamServer
  extends Server
  implements CustomTransportStrategy
{
  readonly transportId: symbol = NATS_JETSTREAM_TRANSPORT;
  private nc: NatsConnection;
  private codec: Codec<JSON>;
  private jsm: JetStreamManager;
  private readonly connectionStatus = new ConnectionStatus();

  constructor(private options: NatsJetStreamServerOptions) {
    super();
    this.codec = JSONCodec();
    validateEventHandlerErrorOptions(options.eventHandlerError);
  }

  async listen(callback: () => void) {
    if (!this.nc) {
      this.nc = await connect(this.options.connectionOptions);
      this.connectionStatus.track(this.nc);
      if (this.options.connectionOptions.connectedHook) {
        this.options.connectionOptions.connectedHook(this.nc);
      }
    }
    this.jsm = await this.nc.jetstreamManager(this.options.jetStreamOptions);
    if (this.options.streamConfig) {
      await this.setupStream();
    }

    await this.bindEventHandlers();
    this.bindMessageHandlers();
    callback();
  }

  async close() {
    if (!this.nc) {
      return;
    }
    await this.nc.drain();
    this.nc = undefined;
    this.connectionStatus.disconnected();
  }

  /** Connection status: `connected`, `disconnected` or `reconnecting`. */
  get status() {
    return this.connectionStatus.status;
  }

  /** Subscribes to connection events: `disconnect`, `reconnect`, `update`. */
  // eslint-disable-next-line @typescript-eslint/ban-types
  on(event: string, callback: Function) {
    this.connectionStatus.on(event, callback);
  }

  /** Returns the underlying NATS connection. */
  unwrap<T = NatsConnection>(): T {
    if (!this.nc) {
      throw new Error(
        'Not initialized. Please call the "listen"/"startAllMicroservices" method before accessing the server.',
      );
    }
    return this.nc as unknown as T;
  }

  private async bindEventHandlers() {
    const eventHandlers = [...this.messageHandlers.entries()].filter(
      ([, handler]) => handler.isEventHandler,
    );

    const nc = this.nc;
    const js = nc.jetstream(this.options.jetStreamOptions);

    for (const [subject, eventHandler] of eventHandlers) {
      const consumerOptions = serverConsumerOptionsBuilder(
        this.options.consumerOptions,
        subject,
      );
      const subscription = await js.subscribe(subject, consumerOptions);
      this.logger.log(`Subscribed to ${subject} events`);
      const done = (async () => {
        for await (const msg of subscription) {
          let data: unknown;
          try {
            data = this.codec.decode(msg.data);
          } catch (err) {
            this.logger.error(err.message, err.stack);
            // A payload that cannot be decoded will never succeed, so tell
            // the server not to send it again (to any consumer).
            msg.term();
            continue;
          }
          const context = new NatsJetStreamContext([msg, subject]);
          await this.runInProcessingHook(context, async () => {
            try {
              const resultOrStream = await eventHandler(data, context);
              if (isObservable(resultOrStream)) {
                const connectableSource = connectable(
                  resultOrStream.pipe(
                    finalize(() => this.endProcessing(context)),
                  ),
                  {
                    connector: () => new Subject(),
                    resetOnDisconnect: false,
                  },
                );
                // Nest turns handler exceptions into an erroring Observable and
                // logs them, so this is where a failed handler surfaces.
                connectableSource.subscribe({
                  error: () => this.onEventHandlerError(msg),
                });
                connectableSource.connect();
              } else {
                this.endProcessing(context);
              }
            } catch (err) {
              this.endProcessing(context);
              this.logger.error(err.message, err.stack);
              if (this.options.eventHandlerError) {
                this.onEventHandlerError(msg);
              } else {
                msg.term();
              }
            }
          }).catch((err) => this.logger.error(err.message, err.stack));
        }
      })();
      done.then(() => {
        // if the connection is closed or draining, we don't need to unsubscribe as the subscription will be unsubscribed automatically
        if (nc.isDraining() || nc.isClosed()) {
          return;
        }
        subscription.destroy();

        this.logger.log(`Unsubscribed ${subject}`);
      });
    }
  }

  private bindMessageHandlers() {
    const messageHandlers = [...this.messageHandlers.entries()].filter(
      ([, handler]) => !handler.isEventHandler,
    );

    for (const [subject, messageHandler] of messageHandlers) {
      const subscriptionOptions: SubscriptionOptions = {
        queue: this.options.consumerOptions.deliverTo,
        callback: async (err, msg) => {
          if (err) {
            return this.logger.error(err.message, err.stack);
          }
          let payload: unknown;
          try {
            payload = this.codec.decode(msg.data);
          } catch (decodeErr) {
            this.logger.error(
              `Could not decode request on ${msg.subject}: ${decodeErr.message}`,
              decodeErr.stack,
            );
            // Answer with an error packet so the caller fails now instead of
            // waiting for its request timeout.
            msg.respond(
              this.codec.encode({
                err: { status: 'error', message: 'Invalid JSON payload' },
                isDisposed: true,
              } as unknown as JSON),
            );
            return;
          }
          const context = new NatsContext([msg, subject]);
          return this.runInProcessingHook(context, async () => {
            // Await like Nest's own servers: Nest 8's transformToObservable
            // does not unwrap a Promise of an Observable. A rejection still
            // becomes the error reply.
            const response$ = this.transformToObservable(
              await messageHandler(payload, context).catch((err) =>
                throwError(() => err),
              ),
            ).pipe(finalize(() => this.endProcessing(context)));
            // Subscribe inside the hook so the handler runs in its async context.
            this.send(response$, (response) => {
              msg.respond(this.codec.encode(response as JSON));
            });
          }).catch((hookErr) => {
            // A failing start hook: answer so the caller doesn't wait for its
            // timeout, and don't leave an unhandled rejection.
            this.logger.error(hookErr.message, hookErr.stack);
            msg.respond(
              this.codec.encode({
                err: { status: 'error', message: 'Internal server error' },
                isDisposed: true,
              } as unknown as JSON),
            );
          });
        },
      };

      this.nc.subscribe(subject, subscriptionOptions);
      this.logger.log(`Subscribed to ${subject} messages`);
    }
  }

  /**
   * Runs `work` inside Nest's `onProcessingStartHook`, as Nest's own servers
   * do, and resolves when `work` does, whatever the hook returns. Calls `work`
   * directly on Nest versions without the hook.
   */
  private runInProcessingHook(
    context: BaseRpcContext,
    work: () => Promise<void>,
  ): Promise<void> {
    const start = (this as unknown as ProcessingHooks).onProcessingStartHook;
    if (typeof start !== 'function') {
      return work();
    }
    return new Promise((resolve, reject) => {
      // An async hook that rejects before calling `done` must not leave
      // this promise pending, or the event consumer would stall.
      Promise.resolve(
        start.call(this, this.transportId, context, () => {
          const result = work();
          result.then(resolve, reject);
          return result;
        }),
      ).catch(reject);
    });
  }

  private endProcessing(context: BaseRpcContext) {
    (this as unknown as ProcessingHooks).onProcessingEndHook?.(
      this.transportId,
      context,
    );
  }

  /**
   * Settle a message whose event handler failed, as configured by
   * `eventHandlerError`. Without that option the message is left alone, which
   * is how earlier versions behaved.
   */
  private onEventHandlerError(msg: JsMsg) {
    const handling = this.options.eventHandlerError;
    if (!handling) {
      return;
    }
    if (handling.action === 'term') {
      msg.term();
    } else {
      msg.nak(handling.nakDelay);
    }
  }

  private async setupStream() {
    const { streamConfig } = this.options;
    // Read every page; the first page alone misses streams on busy servers.
    const streams: StreamInfo[] = [];
    for await (const streamInfo of this.jsm.streams.list()) {
      streams.push(streamInfo);
    }

    const reqStreamConfigs = !Array.isArray(streamConfig)
      ? [streamConfig]
      : streamConfig;

    for (const requiredStreamConfig of reqStreamConfigs) {
      const stream = streams.find(
        (stream) => stream.config.name === requiredStreamConfig.name,
      );

      if (stream) {
        const streamSubjects = new Set([
          ...stream.config.subjects,
          ...requiredStreamConfig.subjects,
        ]);

        const streamInfo = await this.jsm.streams.update(stream.config.name, {
          ...stream.config,
          ...requiredStreamConfig,
          subjects: [...streamSubjects.keys()],
        });
        this.logger.log(`Stream ${streamInfo.config.name} updated`);
      } else {
        const streamInfo = await this.jsm.streams.add(requiredStreamConfig);
        this.logger.log(`Stream ${streamInfo.config.name} created`);
      }
    }
  }
}

function validateEventHandlerErrorOptions(options?: EventHandlerErrorOptions) {
  if (!options) {
    return;
  }
  if (options.action !== 'term' && options.action !== 'nak') {
    throw new Error(
      `eventHandlerError.action must be 'term' or 'nak', got ${JSON.stringify(
        options.action,
      )}`,
    );
  }
  if (options.nakDelay === undefined) {
    return;
  }
  if (options.action !== 'nak') {
    throw new Error(
      "eventHandlerError.nakDelay is only valid with action 'nak'",
    );
  }
  if (!Number.isFinite(options.nakDelay) || options.nakDelay < 0) {
    throw new Error(
      `eventHandlerError.nakDelay must be a number of milliseconds >= 0, got ${options.nakDelay}`,
    );
  }
}
