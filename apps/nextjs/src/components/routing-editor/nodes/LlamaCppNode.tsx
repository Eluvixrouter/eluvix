"use client";

import { useState, useEffect, useCallback, useRef } from 'react';
import NodeHealthIndicator from '../NodeHealthIndicator';
import { Handle, Position, useReactFlow } from '@xyflow/react';

interface DiscoveredModel {
  id: string;
  name?: string;
  size?: number | string;
  recipe?: string;
  ownedBy?: string;
  labels?: string[];
}

export default function LlamaCppNode({ id, data }: { id: string; data: any }) {
  const { updateNodeData } = useReactFlow();
  const [endpoint, setEndpoint] = useState<string>(data?.endpoint || 'http://localhost:8081');
  const [priority, setPriority] = useState<number>(data?.priority ?? 24);
  const [visionCapable, setVisionCapable] = useState<boolean>(data?.visionCapable ?? false);
  const [selectedModel, setSelectedModel] = useState<string>(data?.selectedModel || '*');
  const [models, setModels] = useState<string[]>(data?.models || []);
  const [details, setDetails] = useState<DiscoveredModel[]>(data?.modelDetails || []);
  const [status, setStatus] = useState<'idle' | 'checking' | 'online' | 'offline'>('idle');
  const [expanded, setExpanded] = useState<boolean>(false);

  const lc = (data?.llamacpp || {}) as Record<string, any>;
  const [ctxSize, setCtxSize] = useState<number>(lc.ctxSize ?? 8192);
  const [nGpuLayers, setNGpuLayers] = useState<number>(lc.nGpuLayers ?? -1);
  const [parallelSlots, setParallelSlots] = useState<number>(lc.parallelSlots ?? 4);
  const [flashAttn, setFlashAttn] = useState<boolean>(lc.flashAttn ?? true);
  const [cacheTypeK, setCacheTypeK] = useState<'f16' | 'q8_0' | 'q4_0'>(lc.cacheTypeK || 'q8_0');
  const [cacheTypeV, setCacheTypeV] = useState<'f16' | 'q8_0' | 'q4_0'>(lc.cacheTypeV || 'q8_0');
  const [speculativeDraftModel, setSpeculativeDraftModel] = useState<string>(
    lc.speculativeDraftModel || ''
  );

  const dataRef = useRef(data);
  useEffect(() => {
    dataRef.current = data;
  });

  const [prevData, setPrevData] = useState(data);
  if (data !== prevData) {
    setPrevData(data);
    if (data) {
      setEndpoint(data.endpoint || 'http://localhost:8081');
      setPriority(data.priority ?? 24);
      setVisionCapable(data.visionCapable ?? false);
      setSelectedModel(data.selectedModel || '*');
      if (Array.isArray(data.models)) setModels(data.models);
      if (Array.isArray(data.modelDetails)) setDetails(data.modelDetails);
      if (data.llamacpp) {
        setCtxSize(data.llamacpp.ctxSize ?? 8192);
        setNGpuLayers(data.llamacpp.nGpuLayers ?? -1);
        setParallelSlots(data.llamacpp.parallelSlots ?? 4);
        setFlashAttn(data.llamacpp.flashAttn ?? true);
        setCacheTypeK(data.llamacpp.cacheTypeK || 'q8_0');
        setCacheTypeV(data.llamacpp.cacheTypeV || 'q8_0');
        setSpeculativeDraftModel(data.llamacpp.speculativeDraftModel || '');
      }
    }
  }

  const syncData = useCallback(
    (updates: Record<string, any>) => {
      if (dataRef.current) {
        Object.assign(dataRef.current, updates);
      }
      if (id) {
        updateNodeData(id, updates);
      }
    },
    [id, updateNodeData]
  );

  const syncLlamaCpp = useCallback(
    (patch: Record<string, any>) => {
      const next = {
        ...(dataRef.current?.llamacpp || {
          ctxSize,
          nGpuLayers,
          parallelSlots,
          flashAttn,
          cacheTypeK,
          cacheTypeV,
          speculativeDraftModel,
        }),
        ...patch,
      };
      syncData({ llamacpp: next });
    },
    [ctxSize, nGpuLayers, parallelSlots, flashAttn, cacheTypeK, cacheTypeV, speculativeDraftModel, syncData]
  );

  const detectModels = useCallback(
    async (targetEndpoint = endpoint) => {
      setStatus('checking');
      try {
        const res = await fetch('/api/v1/detect-models', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: id || dataRef.current?.id || 'llamacpp',
            name: 'llama.cpp Server',
            type: 'llamacpp',
            endpoint: targetEndpoint,
          }),
        });
        const json = await res.json();
        if (json.success && Array.isArray(json.models) && json.models.length > 0) {
          setModels(json.models);
          setDetails(json.details || []);
          setStatus('online');
          syncData({
            endpoint: targetEndpoint,
            models: json.models,
            modelDetails: json.details || [],
            status: 'online',
          });
        } else {
          const preserved =
            Array.isArray(dataRef.current?.models) && dataRef.current.models.length > 0
              ? dataRef.current.models
              : [];
          setModels(preserved);
          setDetails([]);
          setStatus('offline');
          syncData({ endpoint: targetEndpoint, models: preserved, status: 'offline' });
        }
      } catch {
        const preserved =
          Array.isArray(dataRef.current?.models) && dataRef.current.models.length > 0
            ? dataRef.current.models
            : [];
        setModels(preserved);
        setDetails([]);
        setStatus('offline');
        syncData({ endpoint: targetEndpoint, models: preserved, status: 'offline' });
      }
    },
    [endpoint, id, syncData]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void detectModels();
    }, 0);
    return () => clearTimeout(timer);
  }, [detectModels]);

  return (
    <div className="bg-gray-900 border-2 border-lime-400 rounded-lg p-3.5 min-w-[290px] max-w-[350px] shadow-2xl transition hover:shadow-lime-500/10">
      <Handle type="target" position={Position.Left} className="w-3.5 h-3.5 bg-lime-400 -left-2" />

      {/* Header */}
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-gray-800">
        <div className="flex items-center gap-2">
          <div className="flex items-center gap-1.5">
            <NodeHealthIndicator serviceName="llamacpp" liveTelemetry={data?.liveTelemetry} />
            <span className="text-xl">⚙️</span>
          </div>
          <div>
            <div className="font-bold text-lime-300 text-sm">{data?.label || 'llama.cpp Server'}</div>
            <div className="text-[10px] text-gray-400 font-mono">GGUF / llama-server (:8081)</div>
          </div>
        </div>

        <div className="flex items-center gap-1.5">
          {status === 'checking' && (
            <span className="flex items-center gap-1 text-[10px] text-amber-400 bg-amber-500/20 px-2 py-0.5 rounded-full font-medium animate-pulse">
              Scanning
            </span>
          )}
          {status === 'online' && (
            <span className="flex items-center gap-1 text-[10px] text-emerald-300 bg-emerald-500/20 px-2 py-0.5 rounded-full font-medium">
              Online ({models.length})
            </span>
          )}
          {status === 'offline' && (
            <span className="flex items-center gap-1 text-[10px] text-red-400 bg-red-500/20 px-2 py-0.5 rounded-full font-medium">
              Offline
            </span>
          )}
          <button
            onClick={() => detectModels(endpoint)}
            title="Probe /v1/models and /props"
            className="nodrag p-1 text-gray-400 hover:text-lime-300 hover:bg-gray-800 rounded-sm transition"
          >
            ↻
          </button>
        </div>
      </div>

      {/* Controls */}
      <div className="space-y-2 text-xs text-gray-300">
        <div>
          <label className="block text-[11px] font-semibold text-gray-400 mb-1">llama-server Endpoint</label>
          <input
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-lime-400 rounded-sm p-1.5 text-white font-mono text-[11px] outline-hidden transition"
            value={endpoint}
            onChange={(e) => {
              setEndpoint(e.target.value);
              syncData({ endpoint: e.target.value });
            }}
            placeholder="http://localhost:8081"
          />
        </div>

        <div>
          <label className="block text-[11px] font-semibold text-gray-400 mb-1">Active GGUF Model</label>
          {models.length > 0 ? (
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-lime-400 rounded-sm p-1.5 text-white text-xs outline-hidden cursor-pointer"
              value={selectedModel}
              onChange={(e) => {
                setSelectedModel(e.target.value);
                syncData({ selectedModel: e.target.value });
              }}
            >
              <option value="*">All Loaded Models (*)</option>
              {models.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </select>
          ) : (
            <div className="p-1.5 rounded-sm bg-gray-950 border border-gray-800 text-[10px] text-gray-400 flex items-center justify-between">
              <span>Probing /v1/models &amp; /props</span>
              <button onClick={() => detectModels(endpoint)} className="nodrag text-lime-400 hover:underline">
                Scan
              </button>
            </div>
          )}
        </div>

        {/* Engine Flags */}
        <div className="bg-gray-950/90 border border-gray-800 rounded-sm p-2 space-y-1.5">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-lime-300">
              Runtime Parameters
            </span>
            <button
              onClick={() => setExpanded(!expanded)}
              className="nodrag text-[10px] text-lime-400 hover:text-lime-300"
            >
              {expanded ? 'Hide Advanced' : 'Tune Flags'}
            </button>
          </div>
          <div className="grid grid-cols-3 gap-1.5 text-[10px]">
            <div>
              <label className="block text-[9px] text-gray-400">-c Ctx</label>
              <input
                type="number"
                className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1 py-0.5 text-white font-mono"
                value={ctxSize}
                onChange={(e) => {
                  const val = Math.max(512, parseInt(e.target.value, 10) || 8192);
                  setCtxSize(val);
                  syncLlamaCpp({ ctxSize: val });
                }}
              />
            </div>
            <div>
              <label className="block text-[9px] text-gray-400">-ngl</label>
              <input
                type="number"
                className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1 py-0.5 text-white font-mono"
                value={nGpuLayers}
                onChange={(e) => {
                  const val = parseInt(e.target.value, 10);
                  const safe = Number.isFinite(val) ? val : -1;
                  setNGpuLayers(safe);
                  syncLlamaCpp({ nGpuLayers: safe });
                }}
              />
            </div>
            <div>
              <label className="block text-[9px] text-gray-400">-np Slots</label>
              <input
                type="number"
                min={1}
                max={128}
                className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1 py-0.5 text-white font-mono"
                value={parallelSlots}
                onChange={(e) => {
                  const val = Math.max(1, parseInt(e.target.value, 10) || 4);
                  setParallelSlots(val);
                  syncLlamaCpp({ parallelSlots: val });
                }}
              />
            </div>
          </div>

          {expanded && (
            <div className="space-y-1.5 pt-1 border-t border-gray-800 text-[10px]">
              <div className="grid grid-cols-2 gap-1.5">
                <div>
                  <label className="block text-[9px] text-gray-400">KV Cache K</label>
                  <select
                    className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1 py-0.5 text-white"
                    value={cacheTypeK}
                    onChange={(e) => {
                      const val = e.target.value as 'f16' | 'q8_0' | 'q4_0';
                      setCacheTypeK(val);
                      syncLlamaCpp({ cacheTypeK: val });
                    }}
                  >
                    <option value="f16">f16</option>
                    <option value="q8_0">q8_0</option>
                    <option value="q4_0">q4_0</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[9px] text-gray-400">KV Cache V</label>
                  <select
                    className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1 py-0.5 text-white"
                    value={cacheTypeV}
                    onChange={(e) => {
                      const val = e.target.value as 'f16' | 'q8_0' | 'q4_0';
                      setCacheTypeV(val);
                      syncLlamaCpp({ cacheTypeV: val });
                    }}
                  >
                    <option value="f16">f16</option>
                    <option value="q8_0">q8_0</option>
                    <option value="q4_0">q4_0</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="block text-[9px] text-gray-400">Speculative Draft Model (-md)</label>
                <input
                  type="text"
                  className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1.5 py-0.5 text-white font-mono"
                  placeholder="/models/draft-q8_0.gguf"
                  value={speculativeDraftModel}
                  onChange={(e) => {
                    setSpeculativeDraftModel(e.target.value);
                    syncLlamaCpp({ speculativeDraftModel: e.target.value });
                  }}
                />
              </div>
              <label className="flex items-center justify-between cursor-pointer text-[10px]">
                <span className="text-gray-300">Flash Attention (-fa on)</span>
                <input
                  type="checkbox"
                  className="nodrag accent-lime-400 w-3 h-3"
                  checked={flashAttn}
                  onChange={(e) => {
                    setFlashAttn(e.target.checked);
                    syncLlamaCpp({ flashAttn: e.target.checked });
                  }}
                />
              </label>
            </div>
          )}
        </div>

        {/* Priority & Vision */}
        <div>
          <div className="flex justify-between items-center mb-0.5">
            <label className="text-[11px] font-semibold text-gray-400">Router Priority</label>
            <span className="text-[11px] font-mono text-lime-300">{priority}</span>
          </div>
          <input
            type="range"
            min="1"
            max="50"
            step="1"
            className="nodrag w-full accent-lime-400 cursor-pointer"
            value={priority}
            onChange={(e) => {
              const val = parseInt(e.target.value, 10) || 1;
              setPriority(val);
              syncData({ priority: val });
            }}
          />
        </div>

        <div className="flex justify-between items-center bg-gray-900/60 p-1.5 rounded-sm border border-gray-800">
          <label className="text-[10px] font-semibold text-gray-400">Vision Projector (--mmproj)</label>
          <input
            type="checkbox"
            className="nodrag accent-cyan-500 w-3 h-3 cursor-pointer"
            checked={visionCapable}
            onChange={(e) => {
              setVisionCapable(e.target.checked);
              syncData({ visionCapable: e.target.checked });
            }}
          />
        </div>
      </div>

      <Handle type="source" position={Position.Right} className="w-3.5 h-3.5 bg-lime-400 -right-2" />
    </div>
  );
}
