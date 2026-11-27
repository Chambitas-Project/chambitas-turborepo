import { Injectable, Logger, InternalServerErrorException, Inject, OnModuleInit } from '@nestjs/common';
import { ClientGrpc } from '@nestjs/microservices';
import { SupabaseService, Database } from '@chambitas/supabase';
import {
  GetRecommendationsRequest,
  GetRecommendationsResponse,
  UpdateMatchStatusRequest,
  UpdateMatchStatusResponse,
  IAnalyticsService
} from '@chambitas/proto';

@Injectable()
export class MatchingService implements OnModuleInit {
  private readonly logger = new Logger(MatchingService.name);
  private analyticsService!: IAnalyticsService;

  constructor(
    private readonly supabase: SupabaseService,
    @Inject('ANALYTICS_PACKAGE') private readonly client: ClientGrpc,
  ) { }

  onModuleInit() {
    this.analyticsService = this.client.getService<IAnalyticsService>('AnalyticsService');
  }

  async getRecommendations(data: GetRecommendationsRequest): Promise<GetRecommendationsResponse> {
    const { userId, limit = 20, page = 1 } = data as any;
    this.logger.log(`Consultando RPC pgvector híbrido para el usuario: ${userId}`);

    try {
      const startTime = Date.now();

      // 1. Obtener perfil del estudiante para verificar su cohorte (test_group)
      const { data: student } = await this.supabase.getClient<Database>()
        .from('student_profiles')
        .select('skills, test_group')
        .eq('id', userId)
        .single();

      const isControlGroup = student?.test_group === 'CONTROL';

      // ========================================================================
      // CASO CONTROL: Consulta SQL directa cronológica plana sin IA/pgvector
      // ========================================================================
      if (isControlGroup) {
        this.logger.log(`Usuario ${userId} es GRUPO CONTROL. Ejecutando consulta SQL directa cronológica.`);
        
        const { data: rawProjects } = await this.supabase.getClient<Database>()
          .from('projects')
          .select('id, created_at')
          .eq('status', 'open')
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .range((page - 1) * limit, page * limit - 1);

        const controlRecommendations = (rawProjects || []).map((p: any) => ({
          jobId: p.id,
          score: 0,
          reason: 'Orden cronológico estándar (Grupo Control).',
          aiMetadata: JSON.stringify({ isControl: true }),
          matchId: ''
        }));

        return { recommendations: controlRecommendations };
      }

      // ========================================================================
      // CASO EXPERIMENTAL: Invocar RPC match_projects_for_student (IA + pgvector)
      // o modo in_memory (Baseline C3c) si MATCHING_MODE === 'in_memory'
      // ========================================================================
      let matches: any[] | null = null;
      let rpcError: any = null;

      if (process.env.MATCHING_MODE === 'in_memory') {
        matches = await this.matchInMemory(userId, limit, (page - 1) * limit);
      } else {
        const res = await this.supabase.getClient<Database>()
          .rpc('match_projects_for_student' as any, {
            p_student_id: userId,
            match_threshold: 0.0,
            match_limit: limit,
            page_offset: (page - 1) * limit
          } as any);
        matches = res.data as any[] | null;
        rpcError = res.error;
      }

      const duration = Date.now() - startTime;

      if (rpcError) {
        throw new InternalServerErrorException(`Fallo en RPC de Supabase: ${rpcError.message}`);
      }

      // Emit analytics event
      this.analyticsService.TrackEvent({
        eventType: 'RECOMMENDATION_LOG',
        source: 'matching-service',
        userId: userId,
        timestamp: Date.now().toString(),
        payloadJson: JSON.stringify({
          response_ms: duration,
          matchesCount: matches?.length || 0
        })
      }).subscribe({
        error: (err) => this.logger.error(`[Analytics] Failed to log recommendation latency`, err.message)
      });

      const studentSkills = (student?.skills || []).map((s: { skill_name?: string; name?: string } | string) =>
        (typeof s === 'string' ? s : s.skill_name || s.name || '').toLowerCase()
      );

      // Filter matches to only include 'open' projects that the user hasn't applied to
      let finalMatches = matches || [];
      if (finalMatches.length > 0) {
        const matchIds = finalMatches.map((m: { id: string }) => m.id);

        const { data: validProjects } = await this.supabase.getClient<Database>()
          .from('projects')
          .select('id, project_required_skills(skills(name))')
          .in('id', matchIds)
          .eq('status', 'open')
          .is('deleted_at', null);

        const { data: applications } = await this.supabase.getClient<Database>()
          .from('applications')
          .select('project_id')
          .eq('student_id', userId)
          .in('project_id', matchIds);

        const validProjectMap = new Map((validProjects || []).map(p => [p.id, p]));
        const appliedProjectIds = new Set((applications || []).map(a => a.project_id));

        finalMatches = finalMatches.filter((m: { id: string; similarity: number; [key: string]: unknown }) =>
          validProjectMap.has(m.id) && !appliedProjectIds.has(m.id)
        ).map((m: { id: string; similarity: number; [key: string]: unknown }) => {
          const project = validProjectMap.get(m.id);
          const rawRequiredSkills = project?.project_required_skills || [];
          const projectSkillsStr = rawRequiredSkills.map(prs =>
            (prs.skills?.name || '').toLowerCase()
          ).filter(Boolean);

          let overlap = 0;
          if (studentSkills.length > 0 && projectSkillsStr.length > 0) {
            const matchCount = projectSkillsStr.filter((ps: string) => studentSkills.includes(ps)).length;
            overlap = matchCount / projectSkillsStr.length;
          }

          const hybridScore = Number(((m.similarity * 0.7) + (overlap * 0.3)).toFixed(4));
          return {
            ...m,
            hybridScore
          };
        });
      }

      const finalRecommendations = finalMatches.map((m: any) => ({
        jobId: m.id,
        score: m.hybridScore,
        reason: `Compatibilidad híbrida del ${(m.hybridScore * 100).toFixed(0)}% (Habilidades + Horarios).`,
        aiMetadata: JSON.stringify({
          cluster: 0,
          skillMatch: m.hybridScore,
          mandatoryOk: true
        }),
        matchId: ''
      }));

      return { recommendations: finalRecommendations };

    } catch (error: any) {
      this.logger.error(`Fallo crítico en orquestador de matching RPC: ${error.message}`);
      return { recommendations: [] };
    }
  }

  // ========================================================================
  // 2. REFACTORIZACIÓN DE 'calculateSingleMatchScore' (Evaluación Atómica O(1))
  // ========================================================================
  async calculateSingleMatchScore(studentId: string, projectId: string): Promise<any> {
    this.logger.log(`Calculando score atómico nativo para estudiante ${studentId} y proyecto ${projectId}`);

    // Invocación de cálculo híbrido O(1) directo en disco.
    // Envía los UUIDs al RPC para que PostgreSQL extraiga los vectores, cruce horarios y calcule distancia.
    const { data: matchResult, error: rpcError } = await this.supabase.getClient<Database>()
      .rpc('evaluate_single_match' as any, {
        p_student_id: studentId,
        p_project_id: projectId
      } as any);

    if (rpcError || matchResult === null) {
      throw new Error(`Error calculando distancia matemática nativa: ${rpcError?.message}`);
    }

    const score = matchResult as unknown as number;

    // Mapeo dinámico basado en el score híbrido
    const strengths: string[] = [];
    const weaknesses: string[] = [];

    if (score >= 0.8) {
      strengths.push('Excelente compatibilidad de horarios y habilidades');
    } else if (score >= 0.6) {
      strengths.push('Buena coincidencia técnica, revisa la disponibilidad de horas');
    } else {
      weaknesses.push('Baja compatibilidad híbrida. Evaluar cruce de horarios y skills.');
    }

    return {
      score: score,
      cluster: 0,
      skillMatchRatio: score,
      mandatoryMatch: true,
      strengths,
      weaknesses
    };
  }

  // ========================================================================
  // 3. OPTIMIZACIÓN DE 'updateMatchStatus' (Timestamps Seguros)
  // ========================================================================
  async updateMatchStatus(data: UpdateMatchStatusRequest): Promise<UpdateMatchStatusResponse> {
    const { matchId, status, userId } = data;

    const { data: match, error: updateError } = await this.supabase.getClient<Database>()
      .from('matches')
      .update({ status: status as any })
      .eq('id', matchId)
      .eq('student_id', userId)
      .select('project_id')
      .single();

    if (updateError || !match) {
      this.logger.error(`Error al actualizar estado del match ${matchId}: ${updateError?.message}`);
      return { success: false };
    }

    if (status === 'accepted') {
      const { error: appError } = await this.supabase.getClient<Database>()
        .from('applications')
        .upsert({
          student_id: userId,
          project_id: match.project_id,
          match_id: matchId,
          status: 'pending',
          cover_note: 'Postulación generada vía Recomendación IA'
          // 'applied_at' omitido intencionalmente para usar DEFAULT now() nativo
        }, {
          onConflict: 'student_id, project_id'
        });

      if (appError) {
        this.logger.error(`Error al crear postulación automática: ${appError.message}`);
      } else {
        this.logger.log(`Postulación oficial creada de forma segura para el estudiante ${userId}`);
      }
    }

    this.logger.log(`Match ${matchId} actualizado a estado: ${status}`);
    return { success: true };
  }

  private cachedProjectVectors: { id: string; title: string; description: string; embedding: number[] }[] | null = null;

  private async matchInMemory(userId: string, limit: number, offset: number): Promise<any[]> {
    const client = this.supabase.getClient<Database>();
    const { data: studentRow } = await client
      .from('student_profiles')
      .select('embedding')
      .eq('id', userId)
      .single();

    const studentVec: number[] = typeof studentRow?.embedding === 'string'
      ? JSON.parse(studentRow.embedding)
      : (studentRow?.embedding || []);

    if (!this.cachedProjectVectors) {
      const { data: projects } = await client
        .from('projects')
        .select('id, title, description, embedding')
        .eq('status', 'open')
        .is('deleted_at', null);

      this.cachedProjectVectors = (projects || [])
        .filter((p: any) => p.embedding)
        .map((p: any) => ({
          id: p.id,
          title: p.title,
          description: p.description,
          embedding: typeof p.embedding === 'string' ? JSON.parse(p.embedding) : p.embedding
        }));
    }

    const scored = this.cachedProjectVectors.map((p) => {
      let dot = 0, normA = 0, normB = 0;
      const len = Math.min(studentVec.length, p.embedding.length);
      for (let i = 0; i < len; i++) {
        const a = studentVec[i] ?? 0;
        const b = p.embedding[i] ?? 0;
        dot += a * b;
        normA += a * a;
        normB += b * b;
      }
      const denom = Math.sqrt(normA) * Math.sqrt(normB);
      const similarity = denom > 0 ? dot / denom : 0;
      return { id: p.id, title: p.title, description: p.description, similarity };
    });

    scored.sort((a, b) => b.similarity - a.similarity);
    return scored.slice(offset, offset + limit);
  }
}
