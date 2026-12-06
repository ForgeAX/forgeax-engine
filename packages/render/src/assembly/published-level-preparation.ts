/** Device work owned by a published Level until its rows retire. */
export interface PublishedLevelPreparation {
  step(): boolean | Promise<void>;
  isCurrent(): boolean;
  select(active: boolean): () => void;
  retireStep(): boolean | Promise<void>;
}
