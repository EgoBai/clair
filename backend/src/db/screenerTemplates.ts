import type { Request, Response, NextFunction } from 'express';
import { randomUUID } from 'node:crypto';
import { authMiddleware } from '../middleware/auth';
import { revision, requireRevision } from '../utils/assetRevision';
import { getServerUserId } from '../utils/serverIdentity';
import { readAsset, saveAssets, assetStorage } from './accountAssets';

type Kind = 'filters' | 'advanced-filters';

// 公开目录只含预设。携带凭据时必须验证，失效会话不能伪装成空清单。
export function catalogAuth(req: Request, res: Response, next: NextFunction) {
  res.set('Cache-Control', 'private, no-store');
  if (req.get('Authorization') || req.params.id?.startsWith('custom_'))
    return authMiddleware(req, res, next);
  next();
}

export function templateStore<T extends {id:string}>(kind: Kind) {
  const memory = new Map<string, T[]>();
  const view = (owner:string, row:T) => ({...row, revision:revision(kind,owner,row)});
  const open = async (req:Request) => {
    const owner = getServerUserId(req);
    const asset = await readAsset(owner,kind);
    const rows = (asset.persistent ? asset.payload : memory.get(owner)) ?? [];
    if (!Array.isArray(rows) || rows.some(row => typeof row?.id !== 'string')) throw Error('模板数据无法读取');
    const save = (res:Response, next:T[]) => {
      if (asset.persistent) return saveAssets(res,[{...asset,payload:next}]);
      if ((memory.get(owner) ?? rows) !== rows) {
        res.status(412).json({success:false,code:'REVISION_CONFLICT'});
        return false;
      }
      memory.set(owner,next);
      return true;
    };
    return {owner, rows: rows as T[], save};
  };

  return {
    async list(req:Request,res:Response) {
      if (!req.get('Authorization')) return [];
      try {
        const {owner,rows} = await open(req);
        return rows.map(row => view(owner,row));
      } catch {
        res.status(503).json({success:false,error:'个人模板读取失败'});
        return null;
      }
    },
    async create(req:Request,res:Response, input:Omit<T,'id'>) {
      const {owner,rows,save} = await open(req);
      const id = (kind === 'filters' ? 'custom_' : 'adv_custom_') + randomUUID();
      const row = {...input, id} as T;
      if (await save(res,[...rows,row])) {
        res.status(201).json({success:true,data:view(owner,row), storageNote:assetStorage('模板仅存于当前进程')});
      }
    },
    async remove(req:Request,res:Response) {
      try {
        const {owner,rows,save} = await open(req);
        const {id} = req.params;
        const row = rows.find(r => r.id === id);
        if (!row) return res.status(404).json({success:false,error:'模板不存在或为系统预设模板'});
        if (!requireRevision(req,res,view(owner,row).revision)) return;
        if (await save(res,rows.filter(r => r.id !== id))) res.json({success:true,data:{deleted:true,id}});
      } catch {
        res.status(503).json({success:false,error:'个人模板未删除'});
      }
    },
  };
}
