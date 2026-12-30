/** UI projection of one memory already included in a turn's context. */
export interface PresentedMemory {
  readonly key: string;
  readonly content: string;
  readonly strategyType?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
}
