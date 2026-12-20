import { BaseRpcContext } from '@nestjs/microservices/ctx-host/base-rpc.context';
import { JsMsg, Msg } from 'nats';

/** The message and, optionally, the pattern of the handler it was routed to. */
export type NatsJetStreamContextArgs = [JsMsg, string?];
export type NatsContextArgs = [Msg, string?];

export class NatsJetStreamContext extends BaseRpcContext<NatsJetStreamContextArgs> {
  constructor(args: NatsJetStreamContextArgs) {
    super(args);
  }

  get message(): JsMsg {
    return this.args[0];
  }

  /** The subject the message arrived on. */
  getSubject(): string {
    return this.message.subject;
  }

  /** The pattern the handler was registered with, or the subject when unknown. */
  getPattern(): string {
    return this.args[1] ?? this.getSubject();
  }
}

export class NatsContext extends BaseRpcContext<NatsContextArgs> {
  constructor(args: NatsContextArgs) {
    super(args);
  }

  get message(): Msg {
    return this.args[0];
  }

  /** The subject the message arrived on. */
  getSubject(): string {
    return this.message.subject;
  }

  /** The pattern the handler was registered with, or the subject when unknown. */
  getPattern(): string {
    return this.args[1] ?? this.getSubject();
  }
}
