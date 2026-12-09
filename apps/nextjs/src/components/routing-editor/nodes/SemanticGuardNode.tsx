"use client";

import { useState, useEffect } from 'react';
import { Handle, Position, useReactFlow } from '@xyflow/react';

export default function SemanticGuardNode({ id, data }: { id: string; data: any }) {
  const { updateNodeData } = useReactFlow();
  const [routeName, setRouteName] = useState(data?.routeName || 'prompt-injection-guard');
  const [encoder, setEncoder] = useState(data?.encoder || 'deberta-v3-injection');
  const [similarityThreshold, setSimilarityThreshold] = useState(data?.threshold ?? 0.82);
  const [action, setAction] = useState(data?.enforcementAction || data?.action || 'block');
  const [neuralEnabled, setNeuralEnabled] = useState<boolean>(Boolean(data?.neuralClassifier?.enabled));
  const [neuralUpstreamId, setNeuralUpstreamId] = useState<string>(data?.neuralClassifier?.upstreamId || '');
  const [neuralModel, setNeuralModel] = useState<string>(data?.neuralClassifier?.model || 'Qwen/Qwen3Guard-Gen-4B');
  const [neuralFailClosed, setNeuralFailClosed] = useState<boolean>(Boolean(data?.neuralClassifier?.failClosed));
  const [neuralCheckOutput, setNeuralCheckOutput] = useState<boolean>(Boolean(data?.neuralClassifier?.checkOutput));

  // Keep local editable state in sync when the node data reference changes
  // (layout load, undo/redo, decompile). Adjusting state during render is the
  // React-sanctioned replacement for a resync effect: React discards this
  // render and re-renders with the new state before committing.
  const [prevData, setPrevData] = useState(data);
  if (data !== prevData) {
    setPrevData(data);
    if (data) {
      if (data?.routeName !== undefined) setRouteName(data.routeName);
      if (data?.encoder !== undefined) setEncoder(data.encoder);
      if (data?.threshold !== undefined) setSimilarityThreshold(data.threshold);
      if (data?.enforcementAction !== undefined || data?.action !== undefined) setAction(data.enforcementAction || data.action);
      if (data?.neuralClassifier !== undefined) {
        setNeuralEnabled(Boolean(data.neuralClassifier?.enabled));
        setNeuralUpstreamId(data.neuralClassifier?.upstreamId || '');
        setNeuralModel(data.neuralClassifier?.model || 'Qwen/Qwen3Guard-Gen-4B');
        setNeuralFailClosed(Boolean(data.neuralClassifier?.failClosed));
        setNeuralCheckOutput(Boolean(data.neuralClassifier?.checkOutput));
      }
    }
  }

  // Persist missing defaults into the node data via the store, never by
  // mutating the `data` prop. Guarded so each default is written once.
  // routeName uses an `=== undefined` guard because its text input can be
  // cleared to '' — a `!data.routeName` guard would re-fire forever.
  useEffect(() => {
    if (!data || !id) return;
    const missing: Record<string, unknown> = {};
    if (data.routeName === undefined) missing.routeName = routeName;
    if (!data.encoder) missing.encoder = encoder;
    if (data.threshold === undefined) missing.threshold = similarityThreshold;
    if (!data.enforcementAction) missing.enforcementAction = action;
    if (!data.threatVectors) {
      missing.threatVectors = {
        instructionOverride: true,
        danJailbreak: true,
        systemPromptLeak: true,
        obfuscation: true
      };
    }
    if (!data.bannedPhrases) missing.bannedPhrases = [];
    if (Object.keys(missing).length > 0) updateNodeData(id, missing);
  }, [data, id, updateNodeData, routeName, encoder, similarityThreshold, action]);

  const syncData = (updates: Record<string, any>) => {
    if (data) Object.assign(data, updates);
    if (id) updateNodeData(id, updates);
  };

  const handleRouteChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = e.target.value;
    setRouteName(val);
    syncData({ routeName: val });
  };

  const handleEncoderChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value;
    setEncoder(val);
    syncData({ encoder: val });
  };

  const handleActionChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const val = e.target.value;
    setAction(val);
    syncData({ enforcementAction: val, action: val });
  };

  const handleThresholdChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const val = parseFloat(e.target.value) || 0;
    setSimilarityThreshold(val);
    syncData({ threshold: val });
  };

  const threatVectors = data?.threatVectors || {
    instructionOverride: true,
    danJailbreak: true,
    systemPromptLeak: true,
    obfuscation: true
  };
  const activeVectors = Object.values(threatVectors).filter(Boolean).length;

  return (
    <div className="bg-gray-900 border-2 border-orange-500 rounded-lg p-3.5 min-w-[280px] max-w-[320px] shadow-2xl transition hover:shadow-orange-500/10">
      <Handle type="target" position={Position.Left} className="w-3.5 h-3.5 bg-orange-500 -left-2" />
      
      {/* Header */}
      <div className="flex items-center justify-between pb-2 mb-2 border-b border-gray-800">
        <div className="flex items-center gap-1.5">
          <span className="text-lg">🎯</span>
          <div>
            <div className="font-bold text-orange-400 text-sm">Semantic Router Guard</div>
            <div className="text-[10px] text-gray-400 font-mono">Embedding &amp; Injection Defense</div>
          </div>
        </div>
        <span className="text-[10px] bg-orange-500/20 text-orange-300 px-1.5 py-0.5 rounded-sm font-mono">
          {action.toUpperCase()}
        </span>
      </div>
      
      <div className="text-xs text-gray-300 space-y-2.5">
        <div className="grid grid-cols-2 gap-2">
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">Route Name</label>
            <input 
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-orange-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden transition" 
              value={routeName}
              onChange={handleRouteChange}
              placeholder="e.g. prompt-injection-guard"
            />
          </div>
          <div>
            <label className="block text-[10px] font-semibold text-gray-400 mb-1">Action</label>
            <select
              className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-orange-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden transition cursor-pointer"
              value={action}
              onChange={handleActionChange}
            >
              <option value="block">🚫 Block (400)</option>
              <option value="strip">✂️ Strip Injection</option>
              <option value="divert">🔀 Divert/Honeypot</option>
              <option value="warn">⚠️ Warn &amp; Pass</option>
            </select>
          </div>
        </div>

        <div>
          <label className="block text-[10px] font-semibold text-gray-400 mb-1">Classifier / Encoder Model</label>
          <select 
            className="nodrag w-full bg-gray-950 border border-gray-700 focus:border-orange-500 rounded-sm p-1.5 text-white text-[11px] outline-hidden transition cursor-pointer"
            value={encoder}
            onChange={handleEncoderChange}
          >
            <optgroup label="🛡️ Prompt Injection Classifiers">
              <option value="deberta-v3-injection">DeBERTa-v3 (protectai/prompt-injection-v2)</option>
              <option value="distilbert-injection">DistilBERT Injection (fmops/distilbert-fast)</option>
              <option value="llama-guard-3">Llama-Guard-3:1b (Meta Local Guard)</option>
              <option value="granite-guardian">IBM Granite Guardian 3.0 (2B RAG Guard)</option>
              <option value="shieldgemma-2b">ShieldGemma 2B (Google Safety)</option>
            </optgroup>
            <optgroup label="⚡ Semantic Vector Encoders">
              <option value="fastembed">FastEmbed (Local BAAI/bge-small-en-v1.5)</option>
              <option value="ollama-nomic">Ollama (nomic-embed-text)</option>
              <option value="cohere">Cohere (embed-multilingual-v3.0)</option>
              <option value="openai">OpenAI (text-embedding-3-small)</option>
              <option value="huggingface">HuggingFace (sentence-transformers)</option>
              <option value="billama">Billama Semantic Mesh</option>
            </optgroup>
          </select>
        </div>

        <div>
          <div className="flex justify-between items-center mb-1">
            <label className="text-[10px] font-semibold text-gray-400">Sensitivity Threshold</label>
            <span className="text-[10px] font-mono text-orange-400 font-bold">{similarityThreshold}</span>
          </div>
          <input
            type="range"
            min="0.5"
            max="0.99"
            step="0.01"
            className="nodrag w-full accent-orange-500 cursor-pointer"
            value={similarityThreshold}
            onChange={handleThresholdChange}
          />
        </div>

        {/* Quick Badges Strip */}
        <div className="pt-2 border-t border-gray-800 grid grid-cols-2 gap-1.5 text-[9px] font-mono text-gray-400">
          <div className="flex items-center gap-1 bg-gray-950 px-2 py-1 rounded-sm border border-gray-800">
            <span>🛡️</span>
            <span>Vectors: {activeVectors}/4</span>
          </div>
          <div className="flex items-center gap-1 bg-gray-950 px-2 py-1 rounded-sm border border-gray-800">
            <span>🚫</span>
            <span>Banned: {data?.bannedPhrases?.length || 0}</span>
          </div>
          <div className="flex items-center gap-1 bg-gray-950 px-2 py-1 rounded-sm border border-gray-800">
            <span>⚡</span>
            <span>Sens: {similarityThreshold}</span>
          </div>
          <div className="flex items-center gap-1 bg-gray-950 px-2 py-1 rounded-sm border border-gray-800">
            <span>🎯</span>
            <span>Act: {action}</span>
          </div>
        </div>

        {/* Neural Classifier Sidecar (Qwen3Guard / Llama-Guard) */}
        <div className="pt-2 border-t border-gray-800 space-y-1.5">
          <label className="flex items-center justify-between text-[11px] text-gray-300 cursor-pointer">
            <span className="font-semibold text-orange-300">Neural Classifier Sidecar</span>
            <input
              type="checkbox"
              className="nodrag accent-orange-500 w-3.5 h-3.5 cursor-pointer"
              checked={neuralEnabled}
              onChange={(e) => {
                const enabled = e.target.checked;
                setNeuralEnabled(enabled);
                syncData({
                  neuralClassifier: {
                    enabled,
                    upstreamId: neuralUpstreamId,
                    model: neuralModel,
                    failClosed: neuralFailClosed,
                    checkOutput: neuralCheckOutput,
                  },
                });
              }}
            />
          </label>
          {neuralEnabled && (
            <div className="space-y-1.5 bg-gray-950 p-2 rounded-sm border border-gray-800">
              <div>
                <label className="block text-[9px] text-gray-400">Sidecar Upstream ID</label>
                <input
                  type="text"
                  className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1.5 py-0.5 text-[10px] font-mono text-gray-100"
                  placeholder="vllm-guard-4b"
                  value={neuralUpstreamId}
                  onChange={(e) => {
                    const val = e.target.value;
                    setNeuralUpstreamId(val);
                    syncData({
                      neuralClassifier: {
                        enabled: true,
                        upstreamId: val,
                        model: neuralModel,
                        failClosed: neuralFailClosed,
                        checkOutput: neuralCheckOutput,
                      },
                    });
                  }}
                />
              </div>
              <div>
                <label className="block text-[9px] text-gray-400">Classifier Model</label>
                <input
                  type="text"
                  className="nodrag w-full bg-gray-900 border border-gray-700 rounded-sm px-1.5 py-0.5 text-[10px] font-mono text-gray-100"
                  placeholder="Qwen/Qwen3Guard-Gen-4B"
                  value={neuralModel}
                  onChange={(e) => {
                    const val = e.target.value;
                    setNeuralModel(val);
                    syncData({
                      neuralClassifier: {
                        enabled: true,
                        upstreamId: neuralUpstreamId,
                        model: val,
                        failClosed: neuralFailClosed,
                        checkOutput: neuralCheckOutput,
                      },
                    });
                  }}
                />
              </div>
              <div className="flex items-center justify-between text-[9px] text-gray-300 pt-0.5">
                <label className="flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    className="nodrag accent-red-500 w-3 h-3"
                    checked={neuralFailClosed}
                    onChange={(e) => {
                      const failClosed = e.target.checked;
                      setNeuralFailClosed(failClosed);
                      syncData({
                        neuralClassifier: {
                          enabled: true,
                          upstreamId: neuralUpstreamId,
                          model: neuralModel,
                          failClosed,
                          checkOutput: neuralCheckOutput,
                        },
                      });
                    }}
                  />
                  <span>Fail-Closed</span>
                </label>
                <label className="flex items-center gap-1 cursor-pointer">
                  <input
                    type="checkbox"
                    className="nodrag accent-orange-500 w-3 h-3"
                    checked={neuralCheckOutput}
                    onChange={(e) => {
                      const checkOutput = e.target.checked;
                      setNeuralCheckOutput(checkOutput);
                      syncData({
                        neuralClassifier: {
                          enabled: true,
                          upstreamId: neuralUpstreamId,
                          model: neuralModel,
                          failClosed: neuralFailClosed,
                          checkOutput,
                        },
                      });
                    }}
                  />
                  <span>Check Output</span>
                </label>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Dual Out Handles */}
      <div className="mt-3 pt-2 border-t border-gray-800 space-y-2">
        <div className="relative flex items-center justify-between">
          <span className="text-[10px] font-semibold text-orange-400">Match / Safe Stream</span>
          <Handle type="source" position={Position.Right} id="match" className="w-3.5 h-3.5 bg-orange-500 -right-2" />
        </div>
        <div className="relative flex items-center justify-between">
          <span className="text-[10px] font-semibold text-red-400">Threat / Honeypot Sink</span>
          <Handle type="source" position={Position.Right} id="nomatch" className="w-3.5 h-3.5 bg-red-500 -right-2" />
        </div>
      </div>
    </div>
  );
}
