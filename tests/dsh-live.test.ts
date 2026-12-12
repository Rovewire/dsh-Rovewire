import assert from 'node:assert/strict';
import test from 'node:test';
import { DshWindow } from '../src/dsh-live.js';

// Synthetic input replayed through the installed session controllers.
const traces = [
  {
    "version": "0.2.2-rc.3",
    "start": {
      "revision": 0
    },
    "frames": [
      {
        "type": "start",
        "turn": 1,
        "step": 1,
        "attemptId": "a",
        "revision": 1,
        "startedAfterSeq": 0
      },
      {
        "type": "chunk",
        "index": 0,
        "time": 110,
        "chunk": {
          "type": "block-start",
          "index": 0,
          "blockType": "text"
        },
        "attemptId": "a",
        "revision": 2
      },
      {
        "type": "chunk",
        "index": 1,
        "time": 111,
        "chunk": {
          "type": "text-delta",
          "index": 0,
          "text": "A"
        },
        "attemptId": "a",
        "revision": 3
      },
      {
        "type": "end",
        "revision": 4,
        "index": 2,
        "attemptId": "a",
        "outcome": {
          "kind": "abandoned"
        }
      }
    ],
    "resume": {
      "revision": 3,
      "activeAttempt": {
        "attemptId": "a",
        "startedAfterSeq": 0,
        "turn": 1,
        "step": 1,
        "nextIndex": 2,
        "stream": [
          {
            "type": "chunk",
            "time": 110,
            "chunk": {
              "type": "block-start",
              "index": 0,
              "blockType": "text"
            }
          },
          {
            "type": "text-chunks",
            "time0": 111,
            "index": 0,
            "dt": [],
            "texts": [
              "A"
            ]
          }
        ]
      }
    }
  },
  {
    "version": "0.2.2-rc.5",
    "start": {
      "revision": 0
    },
    "frames": [
      {
        "type": "start",
        "turn": 1,
        "step": 1,
        "attemptId": "a",
        "revision": 1,
        "startedAfterSeq": 0
      },
      {
        "type": "chunk",
        "index": 0,
        "time": 110,
        "chunk": {
          "type": "block-start",
          "index": 0,
          "blockType": "text"
        },
        "attemptId": "a",
        "revision": 2
      },
      {
        "type": "chunk",
        "index": 1,
        "time": 111,
        "chunk": {
          "type": "text-delta",
          "index": 0,
          "text": "A"
        },
        "attemptId": "a",
        "revision": 3
      },
      {
        "type": "end",
        "revision": 4,
        "index": 2,
        "attemptId": "a",
        "outcome": {
          "kind": "abandoned"
        }
      }
    ],
    "resume": {
      "revision": 3,
      "activeAttempt": {
        "attemptId": "a",
        "startedAfterSeq": 0,
        "turn": 1,
        "step": 1,
        "nextIndex": 2,
        "stream": [
          {
            "type": "chunk",
            "time": 110,
            "chunk": {
              "type": "block-start",
              "index": 0,
              "blockType": "text"
            }
          },
          {
            "type": "text-chunks",
            "time0": 111,
            "index": 0,
            "dt": [],
            "texts": [
              "A"
            ]
          }
        ]
      }
    }
  }
];

for (const trace of traces) test('DSH live reconnect and abandonment ' + trace.version, () => {
  const live = new DshWindow('scope');
  const reconnect = new DshWindow('scope');
  try {
    live.start({ assistantStream: trace.start });
    for (const f of trace.frames) live.push(f);
    const { frames } = live.pull({ epoch: live.epoch, after: '0' }) as { frames: { kind: string; payload: object }[] };
    assert.deepEqual(frames.map(f => f.kind), ['stream.started', 'content.started', 'content.delta', 'stream.ended']);
    assert.deepEqual(frames[3]!.payload, { state: 'abandoned' });
    const baseline = reconnect.start({ assistantStream: trace.resume });
    assert.match(JSON.stringify(baseline), /"text":"A"/);
    reconnect.push(trace.frames.at(-1));
    assert.throws(() => reconnect.pull({ epoch: live.epoch, after: '0' }));
    assert.throws(() => reconnect.push(trace.frames.at(-1)));
  } finally {
    live.close();
    reconnect.close();
  }
});
