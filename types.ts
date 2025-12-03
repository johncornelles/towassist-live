import { Type } from "@google/genai";

export interface TowTicket {
  pickup: string;
  issue: string;
  vehicle: string;
  safe: boolean;
  destination: string;
  billing: string;
  status: 'collecting' | 'submitted' | 'accepted' | 'en_route';
  driverId?: string;
  timestamp: number;
  eta?: number; // Estimated time in minutes
}

export interface Driver {
  id: string;
  name: string;
  status: 'available' | 'busy';
  distance: string;
  rating: number;
  vehicle: string;
  phone: string;
}

export interface ChatMessage {
  role: 'user' | 'agent';
  text: string;
  timestamp: number;
}

export const TowTicketSchema = {
  name: 'submitTowTicket',
  parameters: {
    type: Type.OBJECT,
    description: 'Submit a towing ticket with collected details.',
    properties: {
      pickup: { type: Type.STRING, description: 'Pickup location address or landmark' },
      issue: { type: Type.STRING, description: 'The issue with the vehicle (flat tire, accident, etc)' },
      vehicle: { type: Type.STRING, description: 'Vehicle make and model' },
      safe: { type: Type.BOOLEAN, description: 'Is the driver in a safe location?' },
      destination: { type: Type.STRING, description: 'Where to tow the vehicle' },
      billing: { type: Type.STRING, description: 'Payment method (Personal, Insurance, Motor Club)' },
    },
    required: ['pickup', 'issue', 'vehicle', 'safe', 'destination', 'billing'],
  },
};