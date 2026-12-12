import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatCursor, ChatTurn, RepoRecord, TaskMessage, WorkerProfile } from './api';
import type { RunLogEntry } from './RunLogs';

export type ChatEvent =
  | { type: 'chatState'; payload: ChatCursor & ChatTurn }
  | { type: 'chatDelta'; payload: ChatCursor & { turnId: string; text: string } };

export type HubEvent =
  | { type: 'workers_updated'; payload: WorkerProfile[] }
  | { type: 'repos_updated'; payload: RepoRecord[] }
  | { type: 'task_updated'; payload: { taskId: string } }
  | { type: 'log'; payload: RunLogEntry }
  | { type: 'message'; payload: TaskMessage }
  | ChatEvent;

export type HubConnection = 'connecting' | 'connected' | 'disconnected';

export function useHubEvents(onEvent: (event: HubEvent) => void, onOpen: (reconnected: boolean) => void) {
  const [connection, setConnection] = useState<HubConnection>('connecting');
  const handlers = useRef({ onEvent, onOpen });

  useLayoutEffect(() => {
    handlers.current = { onEvent, onOpen };
  });

  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${window.location.host}/ws`;
    let socket: WebSocket;
    let retryTimer: number;
    let delay = 1000;
    let connectedOnce = false;

    const connect = () => {
      socket = new WebSocket(url);
      socket.onopen = () => {
        delay = 1000;
        setConnection('connected');
        handlers.current.onOpen(connectedOnce);
        connectedOnce = true;
      };
      socket.onmessage = ({ data }) => {
        let event: HubEvent;
        try {
          event = JSON.parse(data) as HubEvent;
        } catch {
          return;
        }
        if (event?.type) handlers.current.onEvent(event);
      };
      socket.onclose = () => {
        setConnection('disconnected');
        retryTimer = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 10_000);
      };
    };

    connect();
    return () => {
      window.clearTimeout(retryTimer);
      socket.onopen = null;
      socket.onmessage = null;
      socket.onclose = null;
      socket.close();
    };
  }, []);

  return connection;
}
