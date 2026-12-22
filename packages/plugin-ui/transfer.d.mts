/**
 * 标准页 DOM 到协议树的增量变更描述；`kind` 决定使用 `node`、`parent`、`index`、`value`、`event` 与 `action` 中的哪些字段。
 */
export type Change = {
    kind: 'create' | 'update' | 'text' | 'move' | 'insert' | 'remove' | 'listen' | 'unlisten';
    node: number;
    parent?: number;
    index?: number;
    value?: unknown;
    event?: string;
    action?: string;
};
type Batch = {
    page: string;
    baseRevision: string;
    sequence: number;
    revision: string;
    changes: Change[];
};
type Current = {
    batch: Batch;
    full: boolean;
    last: boolean;
};
/**
 * 创建单页的标准页传输通道，同一时间只保留一个待确认帧，关闭或重同步可中断任意传输。
 *
 * 负责帧分片、确认、重同步与字节上限检查。
 *
 * @param page 所属标准页实例标识，用于批次载荷。
 * @returns 包含待确认状态、当前修订号及 clear、reset、ack、send 方法的传输控制器。
 */
export declare function transfer(page: string): {
    readonly pending: boolean;
    readonly revision: string;
    clear: () => void;
    reset(message: {
        sequence: number;
        revision: string;
    }): void;
    ack(message: {
        sequence: number;
        revision: string;
    }): Current | Record<string, never>;
    send(changes: Change[], full: boolean): Current | Record<string, never>;
};
export {};
