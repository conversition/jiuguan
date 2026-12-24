/**
 * memory 包 - Embedding Provider 抽象（审查 §2.3/§6：替换 hash 伪向量）
 * 两级：TransformersProvider（本地 bge 中文模型，真实语义）/ HashProvider（轻量兜底，无依赖）
 * 检索通道 B 通过注入 provider 使用向量（06/05 设计：vec_memory BLOB + 余弦全扫）
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface EmbeddingProvider {
  readonly name: string;
  /** Concrete model + inference settings, distinct from the family shown in logs. */
  readonly modelId?: string;
  readonly dims: number;
  /** 单文本向量 */
  embed(text: string): Promise<number[]>;
  /** 批量向量（向量化管线用） */
  embedBatch(texts: string[]): Promise<number[][]>;
}

export function embeddingModelKey(provider: Pick<EmbeddingProvider, 'name' | 'modelId' | 'dims'>): string {
  return `${provider.modelId ?? provider.name}:${provider.dims}`;
}

/** 与 pg-vector.ts 同一套约定：从 cwd 向上找 pnpm-workspace.yaml 得到仓库根。 */
function workspaceRootFromCwd(): string {
  let cursor = resolve(process.cwd());
  while (true) {
    if (existsSync(resolve(cursor, 'pnpm-workspace.yaml'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return cursor;
    cursor = parent;
  }
}

type FeatureExtractionResult = { data: Float32Array };
type FeatureExtractionPipeline = (
  texts: string[],
  opts: { pooling: string; normalize: boolean },
) => Promise<FeatureExtractionResult>;
type FeatureExtractionPipelineFactory = () => Promise<FeatureExtractionPipeline>;

/** 轻量兜底：字符 n-gram hash 向量（无依赖、确定性；语义弱于 bge，作为 fallback） */
export class HashEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'hash-ngram';
  readonly dims = 256;
  private cache = new Map<string, number[]>();

  constructor(private ngram = 2) {}
  get modelId(): string { return `hash-ngram:${this.ngram}`; }

  embed(text: string): Promise<number[]> {
    const cached = this.cache.get(text);
    if (cached) return Promise.resolve(cached);
    const v = new Array<number>(this.dims).fill(0);
    // 字符 n-gram 统计 + 位置衰减（比 64 维 charCode 桶语义强）
    const grams: string[] = [];
    for (let i = 0; i + this.ngram <= text.length; i++) grams.push(text.slice(i, i + this.ngram));
    for (const g of grams) {
      let h = 0;
      for (let i = 0; i < g.length; i++) h = (h * 31 + g.charCodeAt(i)) >>> 0;
      v[h % this.dims] += 1;
    }
    // L2 归一化
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
    const out = v.map((x) => x / norm);
    this.cache.set(text, out);
    return Promise.resolve(out);
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((t) => this.embed(t)));
  }
}

/** 本地 bge 中文模型（transformers.js / ONNX）——真实语义 embedding */
export class TransformersEmbeddingProvider implements EmbeddingProvider {
  readonly name = 'bge';
  get modelId(): string { return `bge:${this.modelName}:q8:mean:l2`; }
  readonly dims: number;
  private pipe: FeatureExtractionPipeline | null = null;
  private pipePromise: Promise<FeatureExtractionPipeline> | null = null;
  /**
   * onnxruntime-node enters a synchronous native run from the Node event loop.
   * A provider is shared by recall, worldbook activation and background indexes,
   * so never let those callers overlap the same native session.
   */
  private inferenceTail: Promise<void> = Promise.resolve();
  private cache = new Map<string, number[]>();

  constructor(
    private modelName = 'Xenova/bge-small-zh-v1.5',
    private pipelineFactory?: FeatureExtractionPipelineFactory,
  ) {
    // bge-small-zh-v1.5: 512 维
    this.dims = modelName.includes('large') ? 1024 : 512;
  }

  private async loadPipe(): Promise<FeatureExtractionPipeline> {
    if (this.pipelineFactory) return this.pipelineFactory();
    // 动态导入避免顶层依赖（无 transformers 环境时仍可 import 本模块）
    const tf = await import('@huggingface/transformers');
    // 本地模型目录优先（pnpm embed:pull 预下载到 <仓库根>/models/）。
    // hf-mirror 实测不稳定：同一仓库里 config.json 200、tokenizer.json/model_quantized.onnx
    // 直接 UND_ERR_CONNECT_TIMEOUT；一旦远程失败这里就会回落 hash(256)，PG 的 vector(512)
    // 全部拒绝写入。所以先指到本地目录，远程只作为缺文件时的兜底。
    const modelDir = process.env.JG_EMBED_MODEL_DIR
      ?? resolve(workspaceRootFromCwd(), 'models');
    try { tf.env.localModelPath = modelDir; } catch { /* env 配置失败忽略 */ }
    const { pipeline } = tf;
    return await pipeline('feature-extraction', this.modelName, {
      dtype: 'q8',
      // Keep the native session conservative. The Web server favours liveness
      // over parallel embedding throughput; callers are serialized below too.
      session_options: {
        executionMode: 'sequential',
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
      },
    }) as unknown as FeatureExtractionPipeline;
  }

  private async getPipe(): Promise<FeatureExtractionPipeline> {
    if (this.pipe) return this.pipe;
    // Single-flight model loading: concurrent first callers must not create two
    // ONNX sessions (and two native thread pools) for the same provider.
    if (!this.pipePromise) this.pipePromise = this.loadPipe();
    try {
      this.pipe = await this.pipePromise;
      return this.pipe;
    } catch (e) {
      this.pipePromise = null;
      throw e;
    }
  }

  private enqueueInference<T>(run: () => Promise<T>): Promise<T> {
    const current = this.inferenceTail.then(run, run);
    // A failed batch must not poison every later request in the FIFO.
    this.inferenceTail = current.then(() => undefined, () => undefined);
    return current;
  }

  async embed(text: string): Promise<number[]> {
    const cached = this.cache.get(text);
    if (cached) return cached;
    const [batch] = await this.embedBatch([text]);
    this.cache.set(text, batch);
    return batch;
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = [];
    // 分批（每批 32 条，控制内存）。每批单独排队，使交互查询能在
    // 后台大索引的批次之间获得执行机会，而不是被整项任务饿死。
    for (let i = 0; i < texts.length; i += 32) {
      const chunk = texts.slice(i, i + 32);
      const res = await this.enqueueInference(async () => {
        const pipe = await this.getPipe();
        return pipe(chunk, { pooling: 'mean', normalize: true });
      });
      const data = res.data as Float32Array;
      const dim = this.dims;
      for (let j = 0; j < chunk.length; j++) {
        out.push(Array.from(data.slice(j * dim, (j + 1) * dim)));
      }
    }
    return out;
  }
}

/** 工厂：优先 transformers，失败回落 hash */
export async function createEmbeddingProvider(useLocalBge = true): Promise<EmbeddingProvider> {
  if (useLocalBge) {
    try {
      const p = new TransformersEmbeddingProvider();
      await p.embed('测试'); // 加载验证
      return p;
    } catch (e) {
      console.warn(`[embedding] bge 加载失败，回落 hash: ${(e as Error).message.slice(0, 80)}`);
    }
  }
  return new HashEmbeddingProvider();
}
