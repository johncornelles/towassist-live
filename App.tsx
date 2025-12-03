import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter, Routes, Route, Link, useLocation } from 'react-router-dom';
import { GoogleGenAI, LiveServerMessage, Modality, Blob } from '@google/genai';
import { Mic, MicOff, Phone, MapPin, Wrench, Car, Shield, Navigation, CreditCard, Radio, CheckCircle, AlertTriangle, Activity, ChevronRight, X, Clock, PhoneCall, LayoutDashboard, Loader2, AlertCircle } from 'lucide-react';
import { TowTicket, TowTicketSchema, Driver, ChatMessage } from './types';
import { SYSTEM_INSTRUCTION, MOCK_DRIVERS } from './constants';

// --- Audio Helpers (Copied/Adapted from Guidelines) ---

function encode(bytes: Uint8Array) {
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function createBlob(data: Float32Array): Blob {
  const l = data.length;
  const int16 = new Int16Array(l);
  for (let i = 0; i < l; i++) {
    int16[i] = data[i] * 32768;
  }
  return {
    data: encode(new Uint8Array(int16.buffer)),
    mimeType: 'audio/pcm;rate=16000',
  };
}

function decode(base64: string) {
  const binaryString = atob(base64);
  const len = binaryString.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes;
}

async function decodeAudioData(
  data: Uint8Array,
  ctx: AudioContext,
  sampleRate: number,
  numChannels: number,
): Promise<AudioBuffer> {
  const dataInt16 = new Int16Array(data.buffer);
  const frameCount = dataInt16.length / numChannels;
  const buffer = ctx.createBuffer(numChannels, frameCount, sampleRate);

  for (let channel = 0; channel < numChannels; channel++) {
    const channelData = buffer.getChannelData(channel);
    for (let i = 0; i < frameCount; i++) {
      channelData[i] = dataInt16[i * numChannels + channel] / 32768.0;
    }
  }
  return buffer;
}

// --- Context ---

interface AppState {
  ticket: TowTicket | null;
  isLive: boolean;
  isConnecting: boolean;
  error: string | null;
  transcripts: ChatMessage[];
  activeDriver: Driver | null;
  setTicket: (t: TowTicket | null) => void;
  addTranscript: (msg: ChatMessage) => void;
  toggleLive: () => void;
  assignDriver: (d: Driver) => void;
  volume: number; // For visualizer
}

const AppContext = React.createContext<AppState>({} as AppState);

const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [ticket, setTicket] = useState<TowTicket | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [transcripts, setTranscripts] = useState<ChatMessage[]>([]);
  const [activeDriver, setActiveDriver] = useState<Driver | null>(null);
  const [volume, setVolume] = useState(0);

  // Refs for Audio
  const audioContextRef = useRef<AudioContext | null>(null);
  const inputContextRef = useRef<AudioContext | null>(null);
  const sessionPromiseRef = useRef<Promise<any> | null>(null);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const nextStartTimeRef = useRef<number>(0);
  const currentInputTranscription = useRef('');
  const currentOutputTranscription = useRef('');

  const assignDriver = (driver: Driver) => {
    setActiveDriver(driver);
    if (ticket) {
        // Calculate rudimentary ETA: 5 minutes + 2 minutes per mile
        const miles = parseFloat(driver.distance.split(' ')[0]) || 2;
        const calcEta = Math.ceil(5 + (miles * 2));
        
        setTicket({
            ...ticket,
            status: 'en_route',
            driverId: driver.id,
            eta: calcEta
        });
    }
  };

  // ETA Simulation: Decrement ETA every 5 seconds to simulate time passing rapidly for demo
  useEffect(() => {
    let interval: any;
    if (ticket?.status === 'en_route' && ticket.eta && ticket.eta > 0) {
        interval = setInterval(() => {
            setTicket(prev => {
                if (!prev || !prev.eta) return prev;
                return { ...prev, eta: Math.max(1, prev.eta - 1) };
            });
        }, 5000); // 5 seconds real time = 1 minute simulation time
    }
    return () => clearInterval(interval);
  }, [ticket?.status, ticket?.eta]);

  const stopAudio = useCallback(() => {
     if (inputContextRef.current) {
        inputContextRef.current.close();
        inputContextRef.current = null;
     }
     if (audioContextRef.current) {
         audioContextRef.current.close();
         audioContextRef.current = null;
     }
     setIsLive(false);
     setIsConnecting(false);
     setVolume(0);
  }, []);

  const startLive = useCallback(async () => {
    if (isLive || isConnecting) return;
    
    setError(null);
    setIsConnecting(true);

    try {
        // Init Audio Contexts
        const inputAudioContext = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
        const outputAudioContext = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });
        
        // CRITICAL: Resume contexts to ensure they are not suspended by browser autoplay policies
        if (inputAudioContext.state === 'suspended') {
             await inputAudioContext.resume();
        }
        if (outputAudioContext.state === 'suspended') {
             await outputAudioContext.resume();
        }

        inputContextRef.current = inputAudioContext;
        audioContextRef.current = outputAudioContext;
        nextStartTimeRef.current = 0;

        // Request Microphone Access
        let stream;
        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } catch (err) {
            console.error("Microphone access denied:", err);
            throw new Error("Microphone permission denied. Please allow access to use the voice agent.");
        }
        
        // Initialize Gemini
        const ai = new GoogleGenAI({ apiKey: process.env.API_KEY });
        
        // Volume Visualizer Setup
        const analyser = inputAudioContext.createAnalyser();
        analyser.fftSize = 256;
        const dataArray = new Uint8Array(analyser.frequencyBinCount);
        
        const updateVolume = () => {
            if (!inputContextRef.current) return;
            analyser.getByteFrequencyData(dataArray);
            const avg = dataArray.reduce((a, b) => a + b, 0) / dataArray.length;
            setVolume(avg);
            requestAnimationFrame(updateVolume);
        }
        requestAnimationFrame(updateVolume);

        // Declare variable first to handle scope in callback
        let sessionPromise: Promise<any>;

        sessionPromise = ai.live.connect({
        model: 'gemini-2.5-flash-native-audio-preview-09-2025',
        config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction: SYSTEM_INSTRUCTION,
            tools: [{ functionDeclarations: [TowTicketSchema] }],
            speechConfig: {
                voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } },
            },
            inputAudioTranscription: {}, // CORRECTED: No model field needed
            outputAudioTranscription: {} // CORRECTED: No model field needed
        },
        callbacks: {
            onopen: () => {
            console.log("Session Opened");
            setIsLive(true);
            setIsConnecting(false);
            
            const source = inputAudioContext.createMediaStreamSource(stream);
            source.connect(analyser); // For visualization
            
            const scriptProcessor = inputAudioContext.createScriptProcessor(4096, 1, 1);
            scriptProcessor.onaudioprocess = (e) => {
                if (!inputContextRef.current) return;
                const inputData = e.inputBuffer.getChannelData(0);
                const pcmBlob = createBlob(inputData);
                // Use the variable declared in the outer scope
                if (sessionPromise) {
                    sessionPromise.then(session => {
                        session.sendRealtimeInput({ media: pcmBlob });
                    }).catch(err => {
                        console.error("Failed to send input:", err);
                    });
                }
            };
            source.connect(scriptProcessor);
            scriptProcessor.connect(inputAudioContext.destination);
            },
            onmessage: async (message: LiveServerMessage) => {
            // 1. Handle Audio Output
            const base64Audio = message.serverContent?.modelTurn?.parts?.[0]?.inlineData?.data;
            if (base64Audio && audioContextRef.current) {
                const ctx = audioContextRef.current;
                nextStartTimeRef.current = Math.max(nextStartTimeRef.current, ctx.currentTime);
                const audioBuffer = await decodeAudioData(decode(base64Audio), ctx, 24000, 1);
                const source = ctx.createBufferSource();
                source.buffer = audioBuffer;
                source.connect(ctx.destination);
                source.start(nextStartTimeRef.current);
                nextStartTimeRef.current += audioBuffer.duration;
                sourcesRef.current.add(source);
                source.onended = () => sourcesRef.current.delete(source);
            }

            // 2. Handle Transcription
            if (message.serverContent?.outputTranscription) {
                currentOutputTranscription.current += message.serverContent.outputTranscription.text;
            } else if (message.serverContent?.inputTranscription) {
                currentInputTranscription.current += message.serverContent.inputTranscription.text;
            }

            if (message.serverContent?.turnComplete) {
                if (currentInputTranscription.current) {
                    setTranscripts(prev => [...prev, { role: 'user', text: currentInputTranscription.current, timestamp: Date.now() }]);
                    currentInputTranscription.current = '';
                }
                if (currentOutputTranscription.current) {
                    setTranscripts(prev => [...prev, { role: 'agent', text: currentOutputTranscription.current, timestamp: Date.now() }]);
                    currentOutputTranscription.current = '';
                }
            }

            // 3. Handle Tool Calls (submitTowTicket)
            if (message.toolCall) {
                for (const fc of message.toolCall.functionCalls) {
                    if (fc.name === 'submitTowTicket') {
                        const args = fc.args as any;
                        const newTicket: TowTicket = {
                            pickup: args.pickup,
                            issue: args.issue,
                            vehicle: args.vehicle,
                            safe: args.safe,
                            destination: args.destination,
                            billing: args.billing,
                            status: 'submitted',
                            timestamp: Date.now()
                        };
                        setTicket(newTicket);
                        
                        // Send Tool Response
                        sessionPromise.then(session => {
                            session.sendToolResponse({
                                functionResponses: {
                                    id: fc.id,
                                    name: fc.name,
                                    response: { result: 'Ticket Submitted Successfully' }
                                }
                            });
                        });
                    }
                }
            }
            },
            onclose: () => {
                console.log("Session Closed");
                setIsLive(false);
                setIsConnecting(false);
            },
            onerror: (err) => {
                console.error("Session Error", err);
                setIsLive(false);
                setIsConnecting(false);
                setError("Connection lost. Please try again.");
            }
        }
        });
        sessionPromiseRef.current = sessionPromise;
    } catch (e: any) {
        console.error("Start Live Error:", e);
        setIsConnecting(false);
        stopAudio();
        setError(e.message || "Failed to start call.");
    }

  }, [isLive, isConnecting, ticket, stopAudio]);

  const toggleLive = () => {
    if (isLive) {
        stopAudio();
    } else {
        startLive();
    }
  };

  return (
    <AppContext.Provider value={{ ticket, isLive, isConnecting, error, transcripts, activeDriver, setTicket, addTranscript: () => {}, toggleLive, assignDriver, volume }}>
      {children}
    </AppContext.Provider>
  );
};

const useTowContext = () => React.useContext(AppContext);


// --- Components ---

const GlowOrb = () => {
    const { isLive, isConnecting, volume } = useTowContext();
    // Scale visualization based on volume (0-255)
    const scale = isLive ? 1 + (volume / 100) : 1;
    
    return (
        <div className="relative flex items-center justify-center h-48 w-48 mx-auto mb-8">
            <div 
                className={`absolute inset-0 rounded-full blur-3xl transition-all duration-300 ${isLive ? 'bg-blue-400/30' : 'bg-gray-300/10'}`}
                style={{ transform: `scale(${scale * 1.2})` }}
            />
            <div 
                className={`relative z-10 w-24 h-24 rounded-full bg-gradient-to-tr from-blue-400 to-purple-500 shadow-lg flex items-center justify-center transition-all duration-200 ${isLive ? 'animate-pulse-slow' : 'grayscale'}`}
                style={{ transform: `scale(${scale})` }}
            >
                <div className="w-20 h-20 rounded-full bg-white/90 backdrop-blur-sm flex items-center justify-center">
                    <div className={`w-16 h-16 rounded-full bg-gradient-to-br from-blue-100 to-purple-100 flex items-center justify-center`}>
                         {isConnecting ? (
                             <Loader2 className="text-blue-500 w-8 h-8 animate-spin" />
                         ) : isLive ? (
                             <Activity className="text-blue-500 w-8 h-8 animate-bounce" />
                         ) : (
                             <MicOff className="text-gray-400 w-8 h-8" />
                         )}
                    </div>
                </div>
            </div>
        </div>
    );
};

const TranscriptItem: React.FC<{ msg: ChatMessage }> = ({ msg }) => {
    const isAgent = msg.role === 'agent';
    return (
        <div className={`flex ${isAgent ? 'justify-start' : 'justify-end'} mb-3`}>
            <div className={`max-w-[85%] p-3 rounded-2xl text-sm ${isAgent ? 'bg-white text-slate-700 shadow-sm border border-slate-100 rounded-tl-none' : 'bg-blue-500 text-white rounded-tr-none'}`}>
                {msg.text}
            </div>
        </div>
    );
};

const DetailCard = ({ label, value, icon: Icon, active }: { label: string, value: string | undefined, icon: any, active: boolean }) => (
    <div className={`p-4 rounded-xl border transition-all duration-300 ${value ? 'bg-white border-blue-200 shadow-sm' : 'bg-slate-50/50 border-slate-100'}`}>
        <div className="flex items-center gap-3 mb-1">
            <div className={`p-1.5 rounded-lg ${value ? 'bg-blue-50 text-blue-500' : 'bg-slate-100 text-slate-400'}`}>
                <Icon size={16} />
            </div>
            <span className="text-xs font-medium text-slate-400 uppercase tracking-wider">{label}</span>
        </div>
        <div className={`font-semibold text-lg ${value ? 'text-slate-800' : 'text-slate-300 italic'}`}>
            {value || "Pending..."}
        </div>
    </div>
);

const DriverStatusCard = () => {
    const { activeDriver, ticket } = useTowContext();
    
    if (!activeDriver || !ticket) return null;

    return (
        <div className="col-span-2 bg-gradient-to-r from-slate-800 to-slate-900 rounded-xl p-5 text-white shadow-lg shadow-blue-200/50 relative overflow-hidden">
            <div className="absolute top-0 right-0 p-4 opacity-10">
                <Car size={120} />
            </div>
            <div className="relative z-10">
                <div className="flex items-center justify-between mb-4">
                    <div>
                        <div className="text-xs text-slate-400 uppercase tracking-widest font-semibold mb-1">Dispatched Unit</div>
                        <div className="text-2xl font-bold">{activeDriver.name}</div>
                        <div className="text-sm text-slate-300">{activeDriver.vehicle}</div>
                    </div>
                    <div className="text-right">
                        <div className="flex items-center gap-2 justify-end text-emerald-400 font-bold mb-1">
                            <Clock className="animate-pulse" size={18}/>
                            <span className="text-xl">{ticket.eta} MIN</span>
                        </div>
                        <div className="text-xs text-slate-400">ESTIMATED ARRIVAL</div>
                    </div>
                </div>
                
                <div className="flex items-center gap-4 pt-4 border-t border-slate-700/50">
                    <div className="flex items-center gap-2 text-sm font-mono bg-white/10 px-3 py-1.5 rounded-lg">
                        <Phone size={14} />
                        {activeDriver.phone}
                    </div>
                    <div className="flex items-center gap-1 text-amber-400 text-sm font-bold">
                        <div className="text-xs text-slate-400 font-normal mr-1">RATING</div>
                        ★ {activeDriver.rating}
                    </div>
                </div>
            </div>
        </div>
    );
};

const AgentView = () => {
    const { ticket, isLive, isConnecting, error, toggleLive, transcripts, activeDriver } = useTowContext();
    const scrollRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if(scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }, [transcripts]);

    return (
        <div className="h-full flex flex-col p-6 relative overflow-hidden">
            {/* Background decoration */}
            <div className="absolute top-0 left-0 w-full h-64 bg-gradient-to-b from-blue-50 to-transparent -z-10" />
            
            <header className="flex justify-between items-start mb-6">
                <h1 className="text-2xl font-bold text-slate-800 flex items-center gap-2 mt-2">
                    <Shield className="text-blue-500 fill-blue-500/20" />
                    TowAssist <span className="text-xs font-normal bg-blue-100 text-blue-600 px-2 py-0.5 rounded-full">AI AGENT</span>
                </h1>
                <div className="flex flex-col items-end">
                    <div className="flex items-center gap-3">
                        <Link to="/admin" className="flex items-center gap-2 px-5 py-2.5 rounded-lg font-bold text-sm bg-indigo-600 text-white hover:bg-indigo-700 shadow-lg shadow-indigo-200 transition-all">
                            <LayoutDashboard size={18} />
                            Super Admin
                        </Link>
                        <button 
                            onClick={toggleLive}
                            disabled={isConnecting}
                            className={`flex items-center gap-2 px-5 py-2.5 rounded-full font-bold transition-all shadow-lg ${
                                isLive 
                                ? 'bg-red-50 text-red-500 hover:bg-red-100 border border-red-100 shadow-red-100' 
                                : isConnecting
                                ? 'bg-blue-400 text-white cursor-wait shadow-blue-200'
                                : 'bg-blue-600 text-white hover:bg-blue-700 shadow-blue-200'
                            }`}
                        >
                            {isConnecting ? <><Loader2 size={20} className="animate-spin"/> Connecting...</> : 
                            isLive ? <><PhoneCall size={20}/> End Call</> : <><Phone size={20}/> Start Call</>}
                        </button>
                    </div>
                    {error && (
                        <div className="mt-3 flex items-center gap-2 text-red-600 bg-red-50 px-3 py-1.5 rounded-lg border border-red-100 text-xs font-semibold animate-pulse">
                            <AlertCircle size={14} />
                            {error}
                        </div>
                    )}
                </div>
            </header>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 flex-1 overflow-hidden">
                {/* Left: Interaction Panel */}
                <div className="lg:col-span-5 flex flex-col">
                    <GlowOrb />
                    <div className="flex-1 bg-white/60 backdrop-blur-md rounded-2xl border border-white/50 shadow-inner p-4 overflow-y-auto custom-scrollbar" ref={scrollRef}>
                         {transcripts.length === 0 && (
                             <div className="text-center text-slate-400 mt-10 text-sm">
                                 Start the call to speak with the dispatch agent.
                             </div>
                         )}
                         {transcripts.map((t, i) => <TranscriptItem key={i} msg={t} />)}
                    </div>
                </div>

                {/* Right: Structured Data */}
                <div className="lg:col-span-7 grid grid-cols-2 gap-4 content-start overflow-y-auto pr-2">
                    {activeDriver && <DriverStatusCard />}

                    <DetailCard label="Pickup" value={ticket?.pickup} icon={MapPin} active={!!ticket?.pickup} />
                    <DetailCard label="Issue" value={ticket?.issue} icon={AlertTriangle} active={!!ticket?.issue} />
                    <DetailCard label="Vehicle" value={ticket?.vehicle} icon={Car} active={!!ticket?.vehicle} />
                    <div className={`p-4 rounded-xl border transition-all duration-300 ${ticket?.safe !== undefined ? 'bg-white border-green-200 shadow-sm' : 'bg-slate-50/50 border-slate-100'}`}>
                         <div className="flex items-center gap-3 mb-1">
                            <div className={`p-1.5 rounded-lg ${ticket?.safe !== undefined ? 'bg-green-50 text-green-500' : 'bg-slate-100 text-slate-400'}`}>
                                <CheckCircle size={16} />
                            </div>
                            <span className="text-xs font-medium text-slate-400 uppercase tracking-wider">Safety</span>
                        </div>
                        <div className={`font-semibold text-lg ${ticket ? (ticket.safe ? 'text-green-600' : 'text-red-500') : 'text-slate-300 italic'}`}>
                            {ticket ? (ticket.safe ? 'Safe Location' : 'Unsafe') : 'Pending...'}
                        </div>
                    </div>
                    <DetailCard label="Destination" value={ticket?.destination} icon={Navigation} active={!!ticket?.destination} />
                    <DetailCard label="Billing" value={ticket?.billing} icon={CreditCard} active={!!ticket?.billing} />
                </div>
            </div>
        </div>
    );
};

const DriverView = () => {
    const { ticket, assignDriver, activeDriver } = useTowContext();
    const [rejectedDrivers, setRejectedDrivers] = useState<string[]>([]);
    
    // Only show request if ticket is submitted and no driver assigned yet
    const hasRequest = ticket?.status === 'submitted' && !activeDriver;
    const requestFulfilled = !!activeDriver;

    const handleReject = (driverId: string) => {
        setRejectedDrivers(prev => [...prev, driverId]);
    };

    return (
        <div className="h-full bg-slate-900 text-slate-100 p-6 flex flex-col relative overflow-hidden">
            {/* Tech Background Grid */}
            <div className="absolute inset-0" style={{ backgroundImage: 'radial-gradient(rgba(51, 65, 85, 0.2) 1px, transparent 1px)', backgroundSize: '20px 20px' }}></div>

            <header className="mb-8 relative z-10 flex justify-between items-end border-b border-slate-700 pb-4">
                <div>
                    <div className="text-xs text-slate-400 uppercase tracking-[0.2em] mb-1">Network Status: Online</div>
                    <h2 className="text-2xl font-mono font-bold text-white flex items-center gap-3">
                        <Radio className="text-emerald-400 animate-pulse" /> DISPATCH CONSOLE
                    </h2>
                </div>
                <div className="text-right">
                     <div className="text-3xl font-mono font-bold">{new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                </div>
            </header>

            {/* Live Map Placeholder / Dashboard Content */}
            <div className="flex-1 grid grid-cols-1 gap-6 relative z-10 overflow-hidden">
                
                {/* Active Ticket Alert */}
                {hasRequest && (
                    <div className="bg-amber-500/10 border border-amber-500/50 p-6 rounded-xl animate-pulse relative overflow-hidden group">
                         <div className="absolute top-0 left-0 w-1 h-full bg-amber-500"></div>
                         <div className="flex justify-between items-start">
                             <div>
                                 <h3 className="text-amber-400 font-bold text-lg mb-2 flex items-center gap-2"><AlertTriangle size={20}/> NEW TOW REQUEST</h3>
                                 <div className="grid grid-cols-2 gap-x-8 gap-y-2 text-sm text-amber-100/80">
                                     <div><span className="text-amber-500 uppercase text-xs">Vehicle:</span> {ticket.vehicle}</div>
                                     <div><span className="text-amber-500 uppercase text-xs">Issue:</span> {ticket.issue}</div>
                                     <div className="col-span-2"><span className="text-amber-500 uppercase text-xs">Location:</span> {ticket.pickup}</div>
                                 </div>
                             </div>
                             <div className="text-right">
                                 <div className="text-xs text-amber-500 mb-1">PRIORITY</div>
                                 <div className="font-mono text-2xl font-bold text-white">HIGH</div>
                             </div>
                         </div>
                    </div>
                )}

                {/* Fulfilled State */}
                {requestFulfilled && (
                     <div className="bg-emerald-500/10 border border-emerald-500/50 p-6 rounded-xl">
                         <div className="flex items-center gap-4">
                             <div className="h-12 w-12 rounded-full bg-emerald-500/20 flex items-center justify-center text-emerald-400">
                                 <CheckCircle size={24} />
                             </div>
                             <div>
                                 <h3 className="text-emerald-400 font-bold">DISPATCH CONFIRMED</h3>
                                 <p className="text-slate-400 text-sm">Driver {activeDriver.name} is en route to {ticket?.pickup}</p>
                             </div>
                             <div className="ml-auto text-right">
                                 <div className="text-xs text-slate-500">ETA</div>
                                 <div className="font-mono text-xl font-bold text-white">{ticket?.eta} MIN</div>
                             </div>
                         </div>
                     </div>
                )}

                {/* Driver List */}
                <div className="flex-1 overflow-y-auto">
                    <h3 className="text-slate-400 text-sm font-semibold uppercase tracking-wider mb-4">Available Units</h3>
                    <div className="space-y-3">
                        {MOCK_DRIVERS.map(driver => {
                            const isRejected = rejectedDrivers.includes(driver.id);
                            const canAccept = hasRequest && driver.status === 'available' && !isRejected;

                            return (
                            <div key={driver.id} className={`p-4 rounded-lg border ${driver.status === 'busy' || isRejected ? 'bg-slate-800/50 border-slate-700 opacity-60' : 'bg-slate-800 border-slate-600'} flex items-center justify-between transition-all`}>
                                <div className="flex items-center gap-4">
                                    <div className={`w-10 h-10 rounded-full flex items-center justify-center font-bold ${driver.status === 'available' && !isRejected ? 'bg-blue-600 text-white' : 'bg-slate-600 text-slate-400'}`}>
                                        {driver.name.charAt(0)}
                                    </div>
                                    <div>
                                        <div className="font-bold text-slate-200">{driver.name}</div>
                                        <div className="text-xs text-slate-400 flex items-center gap-2">
                                            <span>{driver.vehicle}</span> • 
                                            <span className={driver.status === 'available' ? 'text-emerald-400' : 'text-amber-400'}>
                                                {isRejected ? 'REJECTED' : driver.status.toUpperCase()}
                                            </span>
                                        </div>
                                    </div>
                                </div>
                                
                                {canAccept ? (
                                    <div className="flex gap-2">
                                        <button 
                                            onClick={() => handleReject(driver.id)}
                                            className="px-3 py-2 bg-slate-700 hover:bg-slate-600 text-slate-200 text-sm font-bold rounded-md transition-colors"
                                            title="Reject Job"
                                        >
                                            <X size={14} />
                                        </button>
                                        <button 
                                            onClick={() => assignDriver(driver)}
                                            className="px-4 py-2 bg-emerald-500 hover:bg-emerald-600 text-white text-sm font-bold rounded-md shadow-lg shadow-emerald-500/20 transition-colors flex items-center gap-2"
                                        >
                                            ACCEPT JOB <ChevronRight size={14} />
                                        </button>
                                    </div>
                                ) : !hasRequest && (
                                    <div className="text-right">
                                        <div className="text-xs text-slate-500">DIST</div>
                                        <div className="font-mono text-slate-300">{driver.distance}</div>
                                    </div>
                                )}
                            </div>
                            );
                        })}
                    </div>
                </div>
            </div>
        </div>
    );
};

const AdminView = () => {
    const { ticket, activeDriver } = useTowContext();
    return (
        <div className="p-8 max-w-5xl mx-auto">
             <div className="flex justify-between items-center mb-8">
                <h1 className="text-3xl font-bold text-slate-800">Super Admin Dashboard</h1>
                <Link to="/" className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded-lg text-sm font-semibold">Exit Admin</Link>
            </div>
            
            {/* Map Visualization Mock */}
            <div className="h-96 bg-slate-100 rounded-2xl border-2 border-dashed border-slate-300 flex items-center justify-center mb-8 relative overflow-hidden group">
                <div className="absolute inset-0 opacity-10 bg-[radial-gradient(circle,_#000000_1px,_transparent_1px)] bg-[size:20px_20px]"></div>
                {ticket && activeDriver ? (
                    <div className="text-center">
                        <Car className="w-16 h-16 text-blue-500 mx-auto mb-2 animate-bounce" />
                        <p className="font-bold text-slate-600">Driver {activeDriver.name} is navigating to pickup.</p>
                        <p className="text-sm text-slate-400 font-mono">{ticket.pickup}</p>
                        <div className="mt-4 h-1 w-64 bg-slate-200 rounded-full overflow-hidden mx-auto">
                             <div className="h-full bg-blue-500 w-2/3 animate-pulse"></div>
                        </div>
                        <p className="mt-2 text-xs text-slate-500 font-mono">ETA: {ticket.eta} MIN</p>
                    </div>
                ) : (
                    <p className="text-slate-400 font-mono">No active routes currently.</p>
                )}
            </div>

            <h2 className="text-xl font-bold text-slate-700 mb-4">Active Tickets</h2>
            <div className="bg-white shadow-sm rounded-xl border border-slate-200 overflow-hidden">
                <table className="w-full text-left">
                    <thead className="bg-slate-50 border-b border-slate-200 text-xs uppercase text-slate-500 font-semibold">
                        <tr>
                            <th className="p-4">Ticket ID</th>
                            <th className="p-4">Status</th>
                            <th className="p-4">Issue</th>
                            <th className="p-4">Location</th>
                            <th className="p-4">Driver</th>
                        </tr>
                    </thead>
                    <tbody>
                        {ticket ? (
                            <tr className="hover:bg-slate-50/50">
                                <td className="p-4 font-mono text-sm text-slate-600">#TOW-{Math.floor(ticket.timestamp / 100000)}</td>
                                <td className="p-4">
                                    <span className={`px-2 py-1 rounded-full text-xs font-bold ${activeDriver ? 'bg-green-100 text-green-700' : 'bg-amber-100 text-amber-700'}`}>
                                        {activeDriver ? 'EN ROUTE' : 'SUBMITTED'}
                                    </span>
                                </td>
                                <td className="p-4">{ticket.issue}</td>
                                <td className="p-4 text-sm text-slate-500 max-w-xs truncate">{ticket.pickup}</td>
                                <td className="p-4 font-medium">{activeDriver ? activeDriver.name : '-'}</td>
                            </tr>
                        ) : (
                            <tr>
                                <td colSpan={5} className="p-8 text-center text-slate-400 italic">No active data</td>
                            </tr>
                        )}
                    </tbody>
                </table>
            </div>
        </div>
    );
};

const SplitLayout = () => {
    return (
        <div className="h-screen w-full flex flex-col lg:flex-row bg-white overflow-hidden">
            {/* Left Panel: Agent */}
            <div className="w-full lg:w-1/2 h-1/2 lg:h-full border-r border-slate-200 relative z-0">
                 <AgentView />
            </div>
            {/* Right Panel: Driver */}
            <div className="w-full lg:w-1/2 h-1/2 lg:h-full relative z-0">
                <DriverView />
            </div>
        </div>
    );
};

const App = () => {
  return (
    <AppProvider>
      <HashRouter>
        <Routes>
          <Route path="/" element={<SplitLayout />} />
          <Route path="/admin" element={<AdminView />} />
        </Routes>
      </HashRouter>
    </AppProvider>
  );
};

export default App;