// File: frontend/src/components/Modals/ChatIA/ModalChatIA.jsx
import React, { useState, useEffect, useRef } from 'react';
import { Modal, Input, Button, Avatar, Spin, Empty, Tag, Select } from 'antd';
import { SendOutlined, RobotOutlined, UserOutlined } from '@ant-design/icons';
import ReactMarkdown from 'react-markdown';
import chatIAService from '../../../services/chatIAService';
import projectService from '../../../services/projectService';
import Messages from '../../Messages/Messages';
import './ModalChatIA.css';

const { TextArea } = Input;

const IRP_RISK_COLORS = {
  Nulo: '#52c41a',
  Bajo: '#a0d911',
  Medio: '#faad14',
  Alto: '#fa8c16',
  'Crítico': '#ff4d4f'
};

// Convierte el documento Markdown almacenado en la BD en una lista de mensajes
// [{ role: 'user'|'ai', timestamp, content }] para renderizarlos como burbujas de chat.
const parseConversation = (markdown) => {
  if (!markdown) return [];
  const parts = markdown.split(/### (🧑 Usuario|🤖 Qwen) — (.+)\n/);
  const messages = [];
  for (let i = 1; i < parts.length; i += 3) {
    const role = parts[i].includes('Usuario') ? 'user' : 'ai';
    const timestamp = parts[i + 1];
    const content = (parts[i + 2] || '').replace(/\n---\s*$/, '').trim();
    if (content) messages.push({ role, timestamp, content });
  }
  return messages;
};

// Modal de chat con la IA local (Ollama/Qwen). Puede abrirse:
//  - Ya enfocado en un proyecto (initialProjectId) — p. ej. desde la tabla de IRP o desde
//    dentro del proyecto (Kanban), donde igual se permite cambiar de proyecto si se desea.
//  - En modo "asistente general" (sin initialProjectId) — el usuario elige el proyecto
//    desde el selector antes de empezar a preguntar.
const ModalChatIA = ({ visible, onClose, initialProjectId = null }) => {
  const [allProjects, setAllProjects] = useState([]);
  const [loadingProjects, setLoadingProjects] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState(initialProjectId);
  const [messages, setMessages] = useState([]);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [sending, setSending] = useState(false);
  const [input, setInput] = useState('');
  const messagesEndRef = useRef(null);

  useEffect(() => {
    if (visible) {
      setSelectedProjectId(initialProjectId);
      loadProjects();
    }
    // eslint-disable-next-line
  }, [visible, initialProjectId]);

  useEffect(() => {
    if (visible && selectedProjectId) {
      loadHistory();
    } else {
      setMessages([]);
    }
    // eslint-disable-next-line
  }, [visible, selectedProjectId]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  const loadProjects = async () => {
    setLoadingProjects(true);
    try {
      const res = await projectService.getProjects(1, 100);
      const list = res.data?.projects || res.data || [];
      setAllProjects(list);
    } catch {
      // silencioso — el selector solo quedará vacío
    } finally {
      setLoadingProjects(false);
    }
  };

  const loadHistory = async () => {
    setLoadingHistory(true);
    try {
      const res = await chatIAService.getConversation(selectedProjectId);
      setMessages(parseConversation(res.data?.contenido_markdown));
    } catch (error) {
      Messages.error('Error', error.message || 'No se pudo cargar la conversación');
    } finally {
      setLoadingHistory(false);
    }
  };

  const handleSend = async () => {
    const mensaje = input.trim();
    if (!mensaje || sending || !selectedProjectId) return;

    setMessages(prev => [...prev, { role: 'user', timestamp: new Date().toLocaleString('es-MX'), content: mensaje }]);
    setInput('');
    setSending(true);
    try {
      const res = await chatIAService.sendMessage(selectedProjectId, mensaje);
      setMessages(parseConversation(res.data?.contenido_markdown));
    } catch (error) {
      Messages.error('Error de la IA', error.message || 'No se pudo obtener respuesta de Ollama');
      // Quita el mensaje optimista si la llamada falló, para no dejar una pregunta "colgada"
      setMessages(prev => prev.slice(0, -1));
      setInput(mensaje);
    } finally {
      setSending(false);
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const selectedProject = allProjects.find(p => p.id === selectedProjectId);

  return (
    <Modal
      title={<span><RobotOutlined /> Asistente de IA — Proyectos NEXOR</span>}
      open={visible}
      onCancel={onClose}
      footer={null}
      width={640}
      centered
      className="chat-ia-modal"
      destroyOnClose
    >
      <div className="chat-ia-project-select">
        <Select
          style={{ width: '100%' }}
          placeholder="Selecciona un proyecto para chatear con la IA"
          value={selectedProjectId}
          onChange={setSelectedProjectId}
          loading={loadingProjects}
          showSearch
          optionFilterProp="label"
          options={allProjects.map(p => ({
            value: p.id,
            label: p.nombre,
            nivel_riesgo: p.nivel_riesgo
          }))}
          optionRender={(option) => (
            <span>
              {option.data.label}
              <Tag color={IRP_RISK_COLORS[option.data.nivel_riesgo] || 'default'} style={{ marginLeft: 8 }}>
                {(option.data.nivel_riesgo || 'Nulo').toUpperCase()}
              </Tag>
            </span>
          )}
        />
        {selectedProject && (
          <Tag color={IRP_RISK_COLORS[selectedProject.nivel_riesgo] || 'default'} style={{ marginLeft: 8 }}>
            {(selectedProject.nivel_riesgo || 'Nulo').toUpperCase()}
            {selectedProject.irp_score != null ? ` · IRP ${(Number(selectedProject.irp_score) * 100).toFixed(0)}%` : ''}
          </Tag>
        )}
      </div>

      <div className="chat-ia-hint">
        La IA responde únicamente con base en los datos reales del proyecto seleccionado (integrantes, tareas, fechas, reuniones, riesgo). Corre localmente vía Ollama — puede tardar unos segundos.
      </div>

      {!selectedProjectId ? (
        <Empty description="Selecciona un proyecto arriba para comenzar a chatear" style={{ padding: '40px 0' }} />
      ) : (
        <>
          <div className="chat-ia-messages">
            <Spin spinning={loadingHistory}>
              {messages.length === 0 && !loadingHistory ? (
                <Empty description="Sin mensajes todavía — pregúntale algo a la IA sobre este proyecto" />
              ) : (
                messages.map((m, idx) => (
                  <div key={idx} className={`chat-ia-bubble-row ${m.role}`}>
                    <Avatar
                      icon={m.role === 'user' ? <UserOutlined /> : <RobotOutlined />}
                      className={`chat-ia-avatar ${m.role}`}
                    />
                    <div className="chat-ia-bubble">
                      <div className="chat-ia-bubble-content">
                        <ReactMarkdown>{m.content}</ReactMarkdown>
                      </div>
                      <div className="chat-ia-timestamp">{m.timestamp}</div>
                    </div>
                  </div>
                ))
              )}
              {sending && (
                <div className="chat-ia-bubble-row ai">
                  <Avatar icon={<RobotOutlined />} className="chat-ia-avatar ai" />
                  <div className="chat-ia-bubble">
                    <Spin size="small" /> <span style={{ marginLeft: 8 }}>Qwen está pensando...</span>
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </Spin>
          </div>

          <div className="chat-ia-input-row">
            <TextArea
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="Pregunta algo sobre este proyecto (Enter para enviar, Shift+Enter para salto de línea)"
              autoSize={{ minRows: 1, maxRows: 4 }}
              disabled={sending}
            />
            <Button
              type="primary"
              icon={<SendOutlined />}
              onClick={handleSend}
              loading={sending}
              disabled={!input.trim()}
            />
          </div>
        </>
      )}
    </Modal>
  );
};

export default ModalChatIA;
