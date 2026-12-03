import { initializeApp, FirebaseApp } from 'firebase/app';
import { getAnalytics, Analytics, isSupported as isAnalyticsSupported } from 'firebase/analytics';
import { getAuth, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, Auth } from 'firebase/auth';
import { 
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  Firestore,
  doc, 
  setDoc, 
  getDoc, 
  collection, 
  getDocs, 
  deleteDoc,
  runTransaction,
  serverTimestamp,
  onSnapshot,
  query,
  where,
  Unsubscribe 
} from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';
import { Vehicle, FormerOwner, Sale, StoreProfile, AuditLog, ContractTemplate, Financier, Salesperson, SystemUser } from '../types';
import { hashPassword, isHashedPassword, sanitizePublicVehicle } from '../utils/security';
import { recompressDataUrlToBudget } from '../utils/imageCompressor';

export class ConcurrencyConflictError extends Error {
  public readonly code = 'CONCURRENCY_CONFLICT';
  public readonly localVersion?: number;
  public readonly remoteVersion?: number;

  constructor(message: string, localVersion?: number, remoteVersion?: number) {
    super(message);
    this.name = 'ConcurrencyConflictError';
    this.localVersion = localVersion;
    this.remoteVersion = remoteVersion;
  }
}

export type FirebaseSyncStatus = 'idle' | 'online' | 'offline';

let syncStatus: FirebaseSyncStatus = 'idle';
let lastSyncAt: string | null = null;
let lastErrorMessage: string | null = null;
let forcedOfflineMode = false;

function markSyncOnline() {
  syncStatus = 'online';
  lastSyncAt = new Date().toISOString();
  lastErrorMessage = null;
}

function markSyncOffline(errorMsg: string) {
  syncStatus = 'offline';
  lastErrorMessage = errorMsg;
}

export const firebaseConnection = {
  getStatus(): FirebaseSyncStatus {
    if (forcedOfflineMode) return 'offline';
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return 'offline';
    return syncStatus;
  },
  getLastSyncAt(): string | null {
    return lastSyncAt;
  },
  getLastError(): string | null {
    return lastErrorMessage;
  },
  setSimulatedOffline(offline: boolean): void {
    forcedOfflineMode = offline;
    if (offline) {
      markSyncOffline('Modo offline simulado ativo.');
    } else {
      syncStatus = 'idle';
      lastErrorMessage = null;
    }
  },
  isSimulatedOffline(): boolean {
    return forcedOfflineMode;
  }
};

function ensureOnlineReady(path: string): void {
  if (forcedOfflineMode) {
    throw new Error(`Firebase offline (simulado) ao acessar ${path}`);
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error(`Sem conexão de rede (navigator.onLine=false) ao acessar ${path}`);
  }
  if (!db) {
    throw new Error(`Instância Firestore indisponível ao acessar ${path}`);
  }
}

let initializedApp: FirebaseApp | null = null;
let initializedDb: Firestore | null = null;
let initializedAuth: Auth | null = null;
let initializedAnalytics: Analytics | null = null;

try {
  initializedApp = initializeApp(firebaseConfig);
  const customDbId = (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId;
  const dbIdArg = customDbId && customDbId !== '(default)' ? customDbId : undefined;
  try {
    initializedDb = initializeFirestore(
      initializedApp,
      {
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager()
        })
      },
      dbIdArg
    );
  } catch {
    initializedDb = dbIdArg
      ? getFirestore(initializedApp, dbIdArg)
      : getFirestore(initializedApp);
  }
  initializedAuth = getAuth(initializedApp);
  if (typeof window !== 'undefined' && firebaseConfig.measurementId) {
    isAnalyticsSupported()
      .then((supported) => {
        if (supported && initializedApp) {
          initializedAnalytics = getAnalytics(initializedApp);
        }
      })
      .catch(() => {});
  }
} catch (initErr) {
  markSyncOffline(initErr instanceof Error ? initErr.message : String(initErr));
  console.warn('Firebase inicializado em modo resiliente local-first:', initErr);
}

export const app = initializedApp as FirebaseApp;
export const db = initializedDb as Firestore;
export const auth = initializedAuth as Auth;
export const analytics = initializedAnalytics;

export const firebaseAuth = {
  async signInStaff(email: string, plainPassword: string): Promise<boolean> {
    if (forcedOfflineMode || !auth) return false;
    const cleanEmail = email.trim().toLowerCase();
    try {
      await signInWithEmailAndPassword(auth, cleanEmail, plainPassword);
      return true;
    } catch {
      try {
        // Auto-provisiona o usuário no Firebase Auth na primeira autenticação caso o provedor Email/Senha esteja ativo no console
        await createUserWithEmailAndPassword(auth, cleanEmail, plainPassword);
        return true;
      } catch {
        // Fallback híbrido seguro quando offline ou quando o provedor Cloud Auth não está habilitado no console
        return false;
      }
    }
  },

  async signOutStaff(): Promise<void> {
    try {
      if (auth && auth.currentUser) {
        await signOut(auth);
      }
    } catch {
      // Ignora erro de rede no encerramento local
    }
  }
};

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
  };
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errMsg = error instanceof Error ? error.message : String(error);
  markSyncOffline(errMsg);
  const errInfo: FirestoreErrorInfo = {
    error: errMsg,
    operationType,
    path,
    authInfo: {
      userId: auth?.currentUser?.uid || null,
      email: auth?.currentUser?.email || null,
    }
  };
  if (!forcedOfflineMode) {
    console.warn('Firestore Fallback (modo híbrido local ativo): ', JSON.stringify(errInfo));
  }
  return errInfo;
}

/**
 * Remove recursivamente chaves com valor `undefined` em objetos planos,
 * preservando instâncias especiais do SDK (como `serverTimestamp()`).
 */
function stripUndefinedFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map(item => stripUndefinedFields(item)) as unknown as T;
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    const cleaned: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        cleaned[k] = stripUndefinedFields(v);
      }
    }
    return cleaned as T;
  }
  return value;
}

/**
 * Garante que o documento de veículo caiba no limite rígido de 1 MB do Firestore
 * preservando TODAS as 10 fotos (recompressão adaptativa em vez de descartar fotos).
 */
const FIRESTORE_SAFE_VEHICLE_BYTES = 850_000;

function estimateVehicleBytes(obj: Vehicle): number {
  try {
    return new TextEncoder().encode(JSON.stringify(obj)).length;
  } catch {
    return JSON.stringify(obj).length * 2;
  }
}

async function fitVehicleToFirestoreLimit(vehicle: Vehicle): Promise<Vehicle> {
  const photos = Array.isArray(vehicle.fotos) ? [...vehicle.fotos] : [];
  if (photos.length === 0) return vehicle;

  let candidate: Vehicle = { ...vehicle, fotos: photos };
  if (estimateVehicleBytes(candidate) <= FIRESTORE_SAFE_VEHICLE_BYTES) {
    return candidate;
  }

  // 1. Recomprime proporcionalmente cada foto base64 para que TODAS as fotos (até 10) caibam no documento
  const baseDocBytes = estimateVehicleBytes({ ...vehicle, fotos: [] });
  const dataUrlIndices = photos
    .map((p, idx) => (typeof p === 'string' && p.startsWith('data:image/') ? idx : -1))
    .filter(idx => idx >= 0);

  if (dataUrlIndices.length > 0) {
    const fixedUrlsBytes = photos
      .filter(p => typeof p === 'string' && !p.startsWith('data:image/'))
      .reduce((acc, u) => acc + u.length + 4, 0);
    const availableForPhotos = Math.max(120_000, FIRESTORE_SAFE_VEHICLE_BYTES - baseDocBytes - fixedUrlsBytes - 15_000);
    const budgetPerPhoto = Math.max(24_000, Math.floor(availableForPhotos / dataUrlIndices.length));

    const recompressedPhotos = await Promise.all(
      photos.map(p =>
        typeof p === 'string' && p.startsWith('data:image/')
          ? recompressDataUrlToBudget(p, budgetPerPhoto)
          : Promise.resolve(p)
      )
    );
    candidate = { ...vehicle, fotos: recompressedPhotos };
  }

  // 2. Fallback extremo caso o ambiente não suporte Canvas e o payload ainda ultrapasse 940 KB
  while (candidate.fotos.length > 1 && estimateVehicleBytes(candidate) > 940_000) {
    candidate = {
      ...candidate,
      fotos: candidate.fotos.slice(0, candidate.fotos.length - 1)
    };
  }
  return candidate;
}

/**
 * Funções de sincronização do banco de dados VA VEÍCULOS
 */
export const firebaseDb = {
  // Salvar / atualizar perfil da loja e logo
  async saveStoreProfile(profile: StoreProfile): Promise<boolean> {
    try {
      ensureOnlineReady('store_config/main');
      await setDoc(doc(db, 'store_config', 'main'), stripUndefinedFields({
        ...profile,
        atualizadoEm: profile.atualizadoEm || new Date().toISOString()
      }), { merge: true });
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.WRITE, 'store_config/main');
      return false;
    }
  },

  async getStoreProfile(): Promise<StoreProfile | null> {
    try {
      ensureOnlineReady('store_config/main');
      const snap = await getDoc(doc(db, 'store_config', 'main'));
      markSyncOnline();
      if (snap.exists()) {
        return snap.data() as StoreProfile;
      }
    } catch (e) {
      handleFirestoreError(e, OperationType.GET, 'store_config/main');
    }
    return null;
  },

  // Salvar / atualizar veículo com transação atômica e controle de concorrência otimista (OCC)
  async saveVehicle(vehicle: Vehicle): Promise<boolean> {
    try {
      ensureOnlineReady(`vehicles/${vehicle.id}`);
      const timestamp = vehicle.atualizadoEm || new Date().toISOString();
      const cloudSafeVehicle = await fitVehicleToFirestoreLimit(vehicle);
      const publicProjection = await fitVehicleToFirestoreLimit(sanitizePublicVehicle(cloudSafeVehicle));
      const vehicleRef = doc(db, 'vehicles', vehicle.id);
      const publicRef = doc(db, 'vehicles_public', vehicle.id);

      const fullPayload = stripUndefinedFields({
        ...cloudSafeVehicle,
        atualizadoEm: timestamp
      });
      const publicPayload = stripUndefinedFields({
        ...publicProjection,
        version: cloudSafeVehicle.version,
        atualizadoEm: timestamp
      });

      try {
        await runTransaction(db, async (tx) => {
          const remoteSnap = await tx.get(vehicleRef);
          if (remoteSnap.exists()) {
            const remoteData = remoteSnap.data() as Partial<Vehicle>;
            if (
              typeof cloudSafeVehicle.version === 'number' &&
              typeof remoteData.version === 'number' &&
              cloudSafeVehicle.version < remoteData.version
            ) {
              throw new ConcurrencyConflictError(
                `Conflito de concorrência na nuvem para o veículo ${cloudSafeVehicle.placa} (remoto v${remoteData.version} > local v${cloudSafeVehicle.version}).`,
                cloudSafeVehicle.version,
                remoteData.version
              );
            }
          }

          tx.set(vehicleRef, fullPayload, { merge: true });
          tx.set(publicRef, publicPayload, { merge: true });
        });
      } catch (txErr) {
        if (txErr instanceof ConcurrencyConflictError) {
          throw txErr;
        }
        // Fallback resiliente caso a transação falhe por contenção ou regra isolada: grava ambas as coleções individualmente
        const [fullOk, pubOk] = await Promise.all([
          setDoc(vehicleRef, fullPayload, { merge: true }).then(() => true).catch(() => false),
          setDoc(publicRef, publicPayload, { merge: true }).then(() => true).catch(() => false)
        ]);
        if (!fullOk || !pubOk) {
          throw txErr;
        }
      }

      markSyncOnline();
      return true;
    } catch (e) {
      if (e instanceof ConcurrencyConflictError) {
        throw e;
      }
      handleFirestoreError(e, OperationType.WRITE, `vehicles/${vehicle.id}`);
      return false;
    }
  },

  async deleteVehicle(vehicleId: string): Promise<boolean> {
    try {
      ensureOnlineReady(`vehicles/${vehicleId}`);
      await Promise.all([
        deleteDoc(doc(db, 'vehicles', vehicleId)),
        deleteDoc(doc(db, 'vehicles_public', vehicleId))
      ]);
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.DELETE, `vehicles/${vehicleId}`);
      return false;
    }
  },

  async getVehicles(): Promise<Vehicle[]> {
    try {
      ensureOnlineReady('vehicles');
      const snap = await getDocs(collection(db, 'vehicles'));
      markSyncOnline();
      return snap.docs.map(d => d.data() as Vehicle);
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'vehicles');
      return [];
    }
  },

  async getPublicVehicles(): Promise<Vehicle[]> {
    try {
      ensureOnlineReady('vehicles_public');
      const q = query(collection(db, 'vehicles_public'), where('status', '==', 'em_estoque'));
      const snap = await getDocs(q);
      markSyncOnline();
      return snap.docs.map(d => sanitizePublicVehicle(d.data() as Vehicle));
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'vehicles_public');
      return [];
    }
  },

  // Escuta em tempo real da vitrine pública de veículos (apenas veículos em estoque)
  subscribeToPublicVehicles(onUpdate: (vehicles: Vehicle[]) => void): Unsubscribe {
    try {
      if (forcedOfflineMode || !db) {
        return () => {};
      }
      const q = query(collection(db, 'vehicles_public'), where('status', '==', 'em_estoque'));
      return onSnapshot(
        q,
        (snapshot) => {
          markSyncOnline();
          const list = snapshot.docs.map(d => sanitizePublicVehicle(d.data() as Vehicle));
          if (list.length > 0 || !snapshot.metadata.fromCache) {
            onUpdate(list);
          }
        },
        (err) => {
          handleFirestoreError(err, OperationType.LIST, 'vehicles_public');
        }
      );
    } catch {
      return () => {};
    }
  },

  // Escuta em tempo real do catálogo completo de veículos para equipe
  subscribeToVehicles(onUpdate: (vehicles: Vehicle[]) => void): Unsubscribe {
    try {
      if (forcedOfflineMode || !db) {
        return () => {};
      }
      return onSnapshot(
        collection(db, 'vehicles'),
        (snapshot) => {
          markSyncOnline();
          const list = snapshot.docs.map(d => d.data() as Vehicle);
          if (list.length > 0) {
            onUpdate(list);
          }
        },
        (err) => {
          handleFirestoreError(err, OperationType.LIST, 'vehicles');
        }
      );
    } catch {
      return () => {};
    }
  },

  // Salvar / atualizar pessoa / antigo dono
  async saveOwner(owner: FormerOwner): Promise<boolean> {
    try {
      ensureOnlineReady(`owners/${owner.id}`);
      await setDoc(doc(db, 'owners', owner.id), stripUndefinedFields({
        ...owner,
        atualizadoEm: owner.atualizadoEm || new Date().toISOString()
      }), { merge: true });
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.WRITE, `owners/${owner.id}`);
      return false;
    }
  },

  async getOwners(): Promise<FormerOwner[]> {
    try {
      ensureOnlineReady('owners');
      const snap = await getDocs(collection(db, 'owners'));
      markSyncOnline();
      return snap.docs.map(d => d.data() as FormerOwner);
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'owners');
      return [];
    }
  },

  // Salvar venda com transação atômica e controle de concorrência otimista (OCC)
  async saveSale(sale: Sale): Promise<boolean> {
    try {
      ensureOnlineReady(`sales/${sale.id}`);
      const timestamp = sale.atualizadoEm || new Date().toISOString();
      const saleRef = doc(db, 'sales', sale.id);

      await runTransaction(db, async (tx) => {
        const remoteSnap = await tx.get(saleRef);
        if (remoteSnap.exists()) {
          const remoteData = remoteSnap.data() as Partial<Sale>;
          if (
            typeof sale.version === 'number' &&
            typeof remoteData.version === 'number' &&
            sale.version < remoteData.version
          ) {
            throw new ConcurrencyConflictError(
              `Conflito de concorrência na nuvem para a venda ${sale.id} (remoto v${remoteData.version} > local v${sale.version}).`,
              sale.version,
              remoteData.version
            );
          }
        }

        tx.set(saleRef, stripUndefinedFields({
          ...sale,
          atualizadoEm: timestamp
        }), { merge: true });
      });

      markSyncOnline();
      return true;
    } catch (e) {
      if (e instanceof ConcurrencyConflictError) {
        throw e;
      }
      handleFirestoreError(e, OperationType.WRITE, `sales/${sale.id}`);
      return false;
    }
  },

  async getSales(): Promise<Sale[] | null> {
    try {
      ensureOnlineReady('sales');
      const snap = await getDocs(collection(db, 'sales'));
      markSyncOnline();
      return snap.docs.map(d => d.data() as Sale);
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'sales');
      return null;
    }
  },

  // Salvar modelo de contrato / recibo
  async saveTemplate(template: ContractTemplate): Promise<boolean> {
    try {
      ensureOnlineReady(`templates/${template.id}`);
      await setDoc(doc(db, 'templates', template.id), stripUndefinedFields({
        ...template,
        atualizadoEm: template.atualizadoEm || new Date().toISOString()
      }), { merge: true });
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.WRITE, `templates/${template.id}`);
      return false;
    }
  },

  // Salvar entrada no log de auditoria
  async saveAuditLog(log: AuditLog): Promise<boolean> {
    try {
      ensureOnlineReady(`audit_logs/${log.id}`);
      await setDoc(doc(db, 'audit_logs', log.id), stripUndefinedFields({
        ...log,
        serverTime: serverTimestamp()
      }));
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.CREATE, `audit_logs/${log.id}`);
      return false;
    }
  },

  async getAuditLogs(): Promise<AuditLog[]> {
    try {
      ensureOnlineReady('audit_logs');
      const snap = await getDocs(collection(db, 'audit_logs'));
      markSyncOnline();
      return snap.docs.map(d => d.data() as AuditLog);
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'audit_logs');
      return [];
    }
  },

  // Paginação sob demanda de logs de auditoria do banco
  async getPaginatedAuditLogs(pageSize: number = 10, pageNumber: number = 1): Promise<{ logs: AuditLog[]; totalCount: number }> {
    try {
      ensureOnlineReady('audit_logs');
      const snap = await getDocs(collection(db, 'audit_logs'));
      markSyncOnline();
      const allLogs = snap.docs.map(d => d.data() as AuditLog).sort(
        (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      );
      const totalCount = allLogs.length;
      const startIdx = (pageNumber - 1) * pageSize;
      const paginatedSlice = allLogs.slice(startIdx, startIdx + pageSize);
      return { logs: paginatedSlice, totalCount };
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'audit_logs');
      return { logs: [], totalCount: 0 };
    }
  },

  // Financeiras & Bancos credenciados
  async saveFinancier(financier: Financier): Promise<boolean> {
    try {
      ensureOnlineReady(`financiers/${financier.id}`);
      await setDoc(doc(db, 'financiers', financier.id), stripUndefinedFields({
        ...financier,
        atualizadoEm: financier.atualizadoEm || new Date().toISOString()
      }), { merge: true });
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.WRITE, `financiers/${financier.id}`);
      return false;
    }
  },

  async deleteFinancier(financierId: string): Promise<boolean> {
    try {
      ensureOnlineReady(`financiers/${financierId}`);
      await deleteDoc(doc(db, 'financiers', financierId));
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.DELETE, `financiers/${financierId}`);
      return false;
    }
  },

  async getFinanciers(): Promise<Financier[]> {
    try {
      ensureOnlineReady('financiers');
      const snap = await getDocs(collection(db, 'financiers'));
      markSyncOnline();
      return snap.docs.map(d => d.data() as Financier);
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'financiers');
      return [];
    }
  },

  // Equipe de Vendedores / Consultores (sem armazenamento de senhas)
  async saveSalesperson(salesperson: Salesperson): Promise<boolean> {
    try {
      ensureOnlineReady(`salespeople/${salesperson.id}`);
      const { senha: _omittedPassword, ...safeSalesperson } = salesperson;
      await setDoc(doc(db, 'salespeople', salesperson.id), stripUndefinedFields({
        ...safeSalesperson,
        atualizadoEm: salesperson.atualizadoEm || new Date().toISOString()
      }), { merge: true });
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.WRITE, `salespeople/${salesperson.id}`);
      return false;
    }
  },

  async deleteSalesperson(salespersonId: string): Promise<boolean> {
    try {
      ensureOnlineReady(`salespeople/${salespersonId}`);
      await deleteDoc(doc(db, 'salespeople', salespersonId));
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.DELETE, `salespeople/${salespersonId}`);
      return false;
    }
  },

  async getSalespeople(): Promise<Salesperson[]> {
    try {
      ensureOnlineReady('salespeople');
      const snap = await getDocs(collection(db, 'salespeople'));
      markSyncOnline();
      return snap.docs.map(d => {
        const { senha: _omittedPassword, ...safeData } = d.data() as Salesperson;
        return safeData;
      });
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'salespeople');
      return [];
    }
  },

  // Usuários do Sistema (Gestores e Vendedores) — senhas sempre com hash SHA-256 + salt
  async saveUser(user: SystemUser): Promise<boolean> {
    try {
      ensureOnlineReady(`users/${user.id}`);
      const hashedSecret = isHashedPassword(user.senha)
        ? user.senha
        : hashPassword(user.senha, user.email);
      await setDoc(doc(db, 'users', user.id), stripUndefinedFields({
        ...user,
        senha: hashedSecret,
        atualizadoEm: user.atualizadoEm || new Date().toISOString()
      }), { merge: true });
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.WRITE, `users/${user.id}`);
      return false;
    }
  },

  async deleteUser(userId: string): Promise<boolean> {
    try {
      ensureOnlineReady(`users/${userId}`);
      await deleteDoc(doc(db, 'users', userId));
      markSyncOnline();
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.DELETE, `users/${userId}`);
      return false;
    }
  },

  async getUsers(): Promise<SystemUser[]> {
    try {
      ensureOnlineReady('users');
      const snap = await getDocs(collection(db, 'users'));
      markSyncOnline();
      return snap.docs.map(d => d.data() as SystemUser);
    } catch (e) {
      handleFirestoreError(e, OperationType.LIST, 'users');
      return [];
    }
  }
};
