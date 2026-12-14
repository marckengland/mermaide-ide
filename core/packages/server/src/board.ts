import type { BoardQueueRequest, BoardSnapshot } from "@mermaide/protocol";
export interface BoardPort {
  snapshot(): Promise<BoardSnapshot>;
  queue(input: BoardQueueRequest): Promise<BoardSnapshot>;
  stop(id: string, operationKey: string): Promise<BoardSnapshot>;
}
