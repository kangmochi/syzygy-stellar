import { Address, contract, xdr } from '@stellar/stellar-sdk';
import type {
  ContractSpecReport,
  NetworkName,
  SpecEvent,
  SpecFunction,
} from '../types.js';
import type { SyzygyRpcClient } from '../rpc/client.js';

const SPEC_SECTION_NAME = 'contractspecv0';
const MAX_WASM_BYTES = 8 * 1024 * 1024; // 8 MB defensive cap for WASM spec parsing

type CachedSpec =
  | { status: 'LOADED'; specBytes: number; functions: SpecFunction[]; events: SpecEvent[] }
  | { status: 'SPEC_UNAVAILABLE'; reason: string };

const specCache = new Map<string, CachedSpec>();

interface UlebResult {
  value: number;
  next: number;
}

function readUleb32(bytes: Uint8Array, offset: number): UlebResult {
  let value = 0;
  let shift = 0;
  let cursor = offset;

  for (let index = 0; index < 5; index += 1) {
    if (cursor >= bytes.length) throw new Error('Truncated WASM unsigned LEB128 value');
    const byte = bytes[cursor];
    if (byte === undefined) throw new Error('Truncated WASM unsigned LEB128 value');
    cursor += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      if (index === 4 && (byte & 0xf0) !== 0) throw new Error('Invalid WASM unsigned LEB128 value');
      return { value, next: cursor };
    }
    shift += 7;
  }

  throw new Error('Invalid WASM unsigned LEB128 value');
}

function extractCustomSections(wasm: Uint8Array, sectionName: string): Uint8Array[] {
  const header = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  if (wasm.length < header.length || header.some((byte, index) => wasm[index] !== byte)) {
    throw new Error('Invalid WASM header');
  }

  const sections: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let cursor = header.length;

  while (cursor < wasm.length) {
    const sectionId = wasm[cursor];
    cursor += 1;
    const size = readUleb32(wasm, cursor);
    cursor = size.next;
    const end = cursor + size.value;
    if (end > wasm.length) throw new Error('Truncated WASM section');

    if (sectionId === 0) {
      const nameLength = readUleb32(wasm, cursor);
      const nameStart = nameLength.next;
      const nameEnd = nameStart + nameLength.value;
      if (nameEnd > end) throw new Error('Truncated WASM custom-section name');
      const name = decoder.decode(wasm.subarray(nameStart, nameEnd));
      if (name === sectionName) sections.push(wasm.slice(nameEnd, end));
    }

    cursor = end;
  }

  return sections;
}

function specTypeName(type: xdr.ScSpecTypeDef): string {
  switch (type.type) {
    case 'scSpecTypeUdt':
      return type.value.name.toString();
    case 'scSpecTypeOption':
      return `Option<${specTypeName(type.value.valueType)}>`;
    case 'scSpecTypeResult':
      return `Result<${specTypeName(type.value.okType)}, ${specTypeName(type.value.errorType)}>`;
    case 'scSpecTypeVec':
      return `Vec<${specTypeName(type.value.elementType)}>`;
    case 'scSpecTypeMap':
      return `Map<${specTypeName(type.value.keyType)}, ${specTypeName(type.value.valueType)}>`;
    case 'scSpecTypeTuple':
      return `(${type.value.valueTypes.map(specTypeName).join(', ')})`;
    case 'scSpecTypeBytesN':
      return `BytesN<${type.value.n}>`;
    default:
      return type.type.replace(/^scSpecType/, '');
  }
}

function mapFunctions(spec: contract.Spec): SpecFunction[] {
  return spec.funcs().map((fn) => {
    const doc = fn.doc.toString();
    const mapped: SpecFunction = {
      name: fn.name.toString(),
      inputs: fn.inputs.map((input) => ({
        name: input.name.toString(),
        type: specTypeName(input.type),
      })),
      outputs: fn.outputs.map(specTypeName),
    };
    if (doc.length > 0) mapped.doc = doc;
    return mapped;
  });
}

function mapEvents(spec: contract.Spec): SpecEvent[] {
  return spec.events().map((event) => ({
    name: event.name.toString(),
    prefixTopics: event.prefixTopics.map((topic) => topic.toString()),
    params: event.params.map((param) => ({
      name: param.name.toString(),
      type: specTypeName(param.type),
    })),
  }));
}

function unavailable(
  contractId: string,
  network: NetworkName,
  reason: string,
  wasmHash?: string,
): ContractSpecReport {
  const report: ContractSpecReport = {
    contractId,
    network,
    status: 'SPEC_UNAVAILABLE',
    functions: [],
    events: [],
    reason,
  };
  if (wasmHash !== undefined) report.wasmHash = wasmHash;
  return report;
}

export async function extractContractSpec(
  rpc: SyzygyRpcClient,
  contractId: string,
  network: NetworkName,
): Promise<ContractSpecReport> {
  try {
    const instanceKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: new Address(contractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyContractInstance(),
        durability: xdr.ContractDataDurability.persistent,
      }),
    );

    const instanceResponse = await rpc.getLedgerEntries([instanceKey.toXdr('base64')]);
    const instanceEntry = instanceResponse.entries[0];
    if (instanceEntry?.val.type !== 'contractData') {
      return unavailable(contractId, network, 'Contract instance ledger entry was not found');
    }

    const instanceValue = instanceEntry.val.value.val;
    if (instanceValue.type !== 'scvContractInstance') {
      return unavailable(contractId, network, 'Contract instance entry does not contain a contract instance');
    }

    const executable = instanceValue.value.executable;
    if (executable.type === 'contractExecutableStellarAsset') {
      return unavailable(contractId, network, 'Stellar Asset Contracts (SACs) do not expose a WASM spec');
    }
    if (executable.type !== 'contractExecutableWasm') {
      return unavailable(contractId, network, 'Contract uses an unsupported external executable reference');
    }

    const wasmHashBytes = executable.value.value;
    const wasmHash = Buffer.from(wasmHashBytes).toString('hex');
    const cached = specCache.get(wasmHash);
    if (cached?.status === 'LOADED') {
      return {
        contractId,
        network,
        status: 'LOADED',
        wasmHash,
        specBytes: cached.specBytes,
        functions: structuredClone(cached.functions),
        events: structuredClone(cached.events),
      };
    }
    if (cached?.status === 'SPEC_UNAVAILABLE') {
      return unavailable(contractId, network, cached.reason, wasmHash);
    }

    const codeKey = xdr.LedgerKey.contractCode(
      new xdr.LedgerKeyContractCode({ hash: new xdr.Hash(wasmHashBytes) }),
    );
    const codeResponse = await rpc.getLedgerEntries([codeKey.toXdr('base64')]);
    const codeEntry = codeResponse.entries[0];
    if (codeEntry?.val.type !== 'contractCode') {
      return unavailable(contractId, network, 'Contract code ledger entry was not found', wasmHash);
    }

    const wasm = codeEntry.val.value.code;
    if (wasm.byteLength > MAX_WASM_BYTES) {
      return unavailable(
        contractId,
        network,
        `Contract WASM exceeds maximum allowed size (${MAX_WASM_BYTES} bytes)`,
        wasmHash,
      );
    }
    const sections = extractCustomSections(wasm, SPEC_SECTION_NAME);
    if (sections.length === 0) {
      const reason = 'WASM does not contain a contractspecv0 custom section';
      specCache.set(wasmHash, { status: 'SPEC_UNAVAILABLE', reason });
      return unavailable(contractId, network, reason, wasmHash);
    }
    if (sections.length > 1) {
      return unavailable(contractId, network, 'WASM contains multiple contractspecv0 custom sections', wasmHash);
    }

    const spec = contract.Spec.fromWasm(wasm);
    const specBytes = sections[0]?.byteLength ?? 0;
    const parsed: CachedSpec = {
      status: 'LOADED',
      specBytes,
      functions: mapFunctions(spec),
      events: mapEvents(spec),
    };
    specCache.set(wasmHash, parsed);

    return {
      contractId,
      network,
      status: 'LOADED',
      wasmHash,
      specBytes,
      functions: structuredClone(parsed.functions),
      events: structuredClone(parsed.events),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return unavailable(contractId, network, `Failed to extract contract spec: ${reason}`);
  }
}
