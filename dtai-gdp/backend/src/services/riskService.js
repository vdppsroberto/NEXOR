// File: backend/src/services/riskService.js
// Implementación del Índice de Riesgo Ponderado (IRP) definido en IMPLEMENTACIONES NEXOR.md:
//
//   IRP = (TareasVencidas/Total * 0.40) + (TareasPorVencer7d/Total * 0.25)
//       + (ColaboradoresSinTareas/TotalColaboradores * 0.20) + (FactorDesequilibrioCarga * 0.15)
//
// Clasificación: Nulo [0-0.25) · Bajo [0.25-0.50) · Medio [0.50-0.75) · Alto [0.75-0.85) · Crítico [0.85-1.00]
// Acción detonante: IRP > 0.75 dispara una sugerencia de redistribución de carga vía Ollama/Qwen.
const riskModel = require('../models/riskModel');
const ollamaService = require('./ollamaService');
const config = require('../config/config');

// Factor de desequilibrio de carga: coeficiente de variación (desviación estándar / media)
// de las tareas asignadas por colaborador. 0 = carga perfectamente equilibrada.
// No se acota a 1 a propósito: cuando toda la carga recae en una sola persona mientras el
// resto está en cero, el desequilibrio es extremo y debe pesar más que un caso moderado.
const calculateLoadImbalanceFactor = (loads) => {
  if (!loads.length) return 0;
  const values = loads.map(l => Number(l.carga));
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  if (mean === 0) return 0;
  const variance = values.reduce((sum, v) => sum + Math.pow(v - mean, 2), 0) / values.length;
  const stdDev = Math.sqrt(variance);
  return stdDev / mean;
};

const classifyIRP = (irp) => {
  if (irp < 0.25) return 'Nulo';
  if (irp < 0.50) return 'Bajo';
  if (irp < 0.75) return 'Medio';
  if (irp < 0.85) return 'Alto';
  return 'Crítico';
};

// Calcula el IRP de un proyecto consultando directamente la base de datos.
const calculateIRP = async (projectId) => {
  const [taskStats, collaboratorLoads] = await Promise.all([
    riskModel.getProjectTaskStats(projectId),
    riskModel.getProjectCollaboratorLoads(projectId)
  ]);

  const totalTareas = taskStats.total;
  const totalColaboradores = collaboratorLoads.length;

  if (totalTareas === 0) {
    return {
      irp: 0,
      classification: 'Nulo',
      totalTareas: 0,
      tareasVencidas: 0,
      tareasPorVencer: 0,
      totalColaboradores,
      colaboradoresSinTareas: collaboratorLoads.filter(c => Number(c.carga) === 0).length,
      vencidasRatio: 0,
      porVencerRatio: 0,
      colabSinTareasRatio: 0,
      factorDesequilibrio: 0
    };
  }

  const colaboradoresSinTareas = collaboratorLoads.filter(c => Number(c.carga) === 0).length;

  const vencidasRatio = taskStats.vencidas / totalTareas;
  const porVencerRatio = taskStats.porVencer / totalTareas;
  const colabSinTareasRatio = totalColaboradores > 0 ? colaboradoresSinTareas / totalColaboradores : 0;
  const factorDesequilibrio = calculateLoadImbalanceFactor(collaboratorLoads);

  const irpRaw = (vencidasRatio * 0.40)
    + (porVencerRatio * 0.25)
    + (colabSinTareasRatio * 0.20)
    + (factorDesequilibrio * 0.15);

  const irp = Math.min(1, Math.max(0, irpRaw));

  return {
    irp,
    classification: classifyIRP(irp),
    totalTareas,
    tareasVencidas: taskStats.vencidas,
    tareasPorVencer: taskStats.porVencer,
    totalColaboradores,
    colaboradoresSinTareas,
    vencidasRatio,
    porVencerRatio,
    colabSinTareasRatio,
    factorDesequilibrio
  };
};

// Recalcula, persiste y — si el IRP supera el umbral configurado (0.75 por defecto) —
// genera una sugerencia de redistribución de carga vía Ollama/Qwen para un proyecto específico.
const recalculateProjectRisk = async (projectId) => {
  const breakdown = await calculateIRP(projectId);

  let sugerenciaIA;
  let context;
  if (breakdown.irp > config.irp.aiThreshold) {
    context = await riskModel.getProjectRiskContext(projectId);
    if (context.project) {
      sugerenciaIA = await ollamaService.generateRedistributionSuggestion({
        project: context.project,
        breakdown,
        overdueTasks: context.overdueTasks,
        pendingTasks: context.pendingTasks,
        collaboratorLoads: context.collaboratorLoads
      });
    }
  }

  await riskModel.saveProjectRiskResult(projectId, {
    nivelRiesgo: breakdown.classification,
    irpScore: Number(breakdown.irp.toFixed(3)),
    sugerenciaIA
  });

  // Acción detonante: avisar al administrador del proyecto que hay una nueva sugerencia de IA.
  if (sugerenciaIA && context?.project?.id_administrador) {
    try {
      const { notify, NotificationTypes } = require('./notificationService');
      await notify({
        tipo: NotificationTypes.RIESGO_ALTO_DETECTADO,
        destinatarios: [context.project.id_administrador],
        parametros: {
          nombreProyecto: context.project.nombre,
          irpPorcentaje: (breakdown.irp * 100).toFixed(1),
          nivelRiesgo: breakdown.classification
        },
        enlaceAccion: `/dashboard/admin`,
        enviarCorreo: true
      });
    } catch (error) {
      console.error(`[RiskService] Error notificando riesgo alto del proyecto ${projectId}:`, error.message);
    }
  }

  return {
    id: projectId,
    nivel_riesgo: breakdown.classification,
    irp_score: Number(breakdown.irp.toFixed(3)),
    sugerencia_generada: sugerenciaIA !== undefined,
    breakdown
  };
};

// Recalcula el IRP de todos los proyectos activos (opcionalmente de un administrador específico).
// Se ejecuta en serie para no saturar Ollama con solicitudes concurrentes.
const recalculateAllProjectsRisk = async (adminId = null) => {
  const projects = await riskModel.getActiveProjectIds(adminId);
  const results = [];
  for (const p of projects) {
    try {
      const result = await recalculateProjectRisk(p.id);
      results.push(result);
    } catch (error) {
      console.error(`[RiskService] Error recalculando IRP del proyecto ${p.id}:`, error.message);
    }
  }
  return results;
};

module.exports = {
  calculateIRP,
  classifyIRP,
  recalculateProjectRisk,
  recalculateAllProjectsRisk
};
