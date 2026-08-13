// File: frontend/src/services/chatIAService.js
import axios from 'axios';

const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000/api/v1';

const api = axios.create({
  baseURL: API_BASE_URL,
  timeout: 130000, // > OLLAMA_TIMEOUT_MS del backend (120s); da margen a cargas en frío del modelo
});

api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    return config;
  },
  (error) => Promise.reject(error)
);

const chatIAService = {
  // Obtener la conversación existente (si la hay) de un proyecto
  getConversation: async (projectId) => {
    try {
      const response = await api.get(`/projects/${projectId}/chat-ia`);
      return response.data;
    } catch (error) {
      const message = error.response?.data?.message || error.message || 'Error al obtener la conversación';
      throw new Error(message);
    }
  },

  // Enviar un mensaje nuevo al chat de IA de un proyecto
  sendMessage: async (projectId, mensaje) => {
    try {
      const response = await api.post(`/projects/${projectId}/chat-ia`, { mensaje });
      return response.data;
    } catch (error) {
      const message = error.response?.data?.message || error.message || 'Error al enviar el mensaje a la IA';
      throw new Error(message);
    }
  }
};

export default chatIAService;
