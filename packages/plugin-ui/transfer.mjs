import { limits } from './registry.mjs';
const encoder = new TextEncoder();
/**
 * 创建单页的标准页传输通道，同一时间只保留一个待确认帧，关闭或重同步可中断任意传输。
 *
 * 负责帧分片、确认、重同步与字节上限检查。
 *
 * @param page 所属标准页实例标识，用于批次载荷。
 * @returns 包含待确认状态、当前修订号及 clear、reset、ack、send 方法的传输控制器。
 */
export function transfer(page) {
    let sequence = 0;
    let revision = '0';
    let frames = [];
    let current;
    function take() {
        if (!frames.length) {
            current = undefined;
            return {};
        }
        const { changes, full } = frames.shift();
        const batch = { page, baseRevision: revision, sequence: ++sequence, revision: String(sequence), changes };
        current = { batch, full, last: frames.length === 0 };
        if (encoder.encode(JSON.stringify(current)).length > limits.batchBytes)
            throw new RangeError('Batch too large');
        return current;
    }
    function clear() {
        frames = [];
        current = undefined;
    }
    return {
        get pending() {
            return Boolean(current);
        },
        get revision() {
            return revision;
        },
        clear,
        reset(message) {
            clear();
            sequence = message.sequence;
            revision = message.revision;
        },
        ack(message) {
            if (!current || message.sequence !== sequence || message.revision !== current.batch.revision)
                throw new Error('Invalid acknowledgement');
            revision = current.batch.revision;
            return take();
        },
        send(changes, full) {
            let part = [];
            const budget = limits.batchBytes - 512 - encoder.encode(JSON.stringify([page, revision])).length;
            let size = 0;
            for (const change of changes) {
                const length = encoder.encode(JSON.stringify(change)).length + 1;
                if (length > budget)
                    throw new RangeError('Change too large');
                if (size + length > budget || part.length === limits.nodes) {
                    frames.push({ changes: part, full });
                    part = [];
                    size = 0;
                }
                part.push(change);
                size += length;
            }
            if (part.length)
                frames.push({ changes: part, full });
            return take();
        }
    };
}
