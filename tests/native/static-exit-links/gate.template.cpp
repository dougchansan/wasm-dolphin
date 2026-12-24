#define NOMINMAX
#include "test-platform.h"
#include <chrono>
#include <atomic>
#include <span>
bool helper_disabled = false, s_ppc_block_profile_enabled = false;
u32 helper_checks = 0, s_ppc_profile_total_blocks = 0, profile_records = 0;
constexpr u32 DOLPHIN_WEB_DISABLE_BLOCK_REDISPATCH = 1, PPC_PROFILE_SAMPLE_MASK = 1023;
// The compact dispatch table is stubbed out below, so only the redispatch policy is counted.
constexpr u32 DOLPHIN_WEB_DISABLE_COMPACT_DISPATCH = 2;
constexpr u32 DOLPHIN_WEB_DISABLE_FUSED_DISPATCH = 1u << 25;
// Give the new gate its own value here so both arms retain warm Wasm dispatch.
constexpr u32 DOLPHIN_WEB_DISABLE_FUSED_INTEGER = 4;
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_BATCH_GROUPS = 8;
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_BODY_SHARING = 512;
constexpr u32 DOLPHIN_WEB_DISABLE_LARGE_BATCH_GROUPS = 1024;
constexpr u32 DOLPHIN_WEB_DISABLE_INT_SEQUENCES = 2048, DOLPHIN_WEB_DISABLE_LWZ_SEQUENCES = 4096;
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_MEM2_DIRECT = 8192;
constexpr u32 BO_BRANCH_IF_TRUE = 8, BO_DONT_CHECK_CONDITION = 16;
bool sharing_disabled = false, fail_install = false, lwz_disabled = false;
bool groups_disabled = false, large_groups_disabled = false;
bool integer_disabled = false;
bool fused_disabled = false;
bool DolphinWebHelperDisabled(u32 bit) {
  if (bit == DOLPHIN_WEB_DISABLE_LWZ_SEQUENCES) return lwz_disabled;
  if (bit == DOLPHIN_WEB_DISABLE_WASM_BODY_SHARING) return sharing_disabled;
  if (bit == DOLPHIN_WEB_DISABLE_LARGE_BATCH_GROUPS) return large_groups_disabled;
  if (bit == DOLPHIN_WEB_DISABLE_WASM_BATCH_GROUPS) return groups_disabled;
  if (bit == DOLPHIN_WEB_DISABLE_FUSED_INTEGER) return integer_disabled;
  if (bit == DOLPHIN_WEB_DISABLE_FUSED_DISPATCH) return fused_disabled;
  if (bit != DOLPHIN_WEB_DISABLE_BLOCK_REDISPATCH) return false;
  ++helper_checks; return helper_disabled;
}
void ApplyRequestedWasmPolicy(CachedInterpreter&) {}
const L::Context* expected_context_at_profile = nullptr;
void RecordPpcBlockProfile(u32, u32) { require(L::active_context == expected_context_at_profile, "source context must close before profiler hook"); ++profile_records; }
u32 ElapsedMicros(std::chrono::steady_clock::time_point, std::chrono::steady_clock::time_point) { return 1; }
// Stand in for an ordinary integer operation that can stop or
// invalidate the source, and use the actual sequence and branch callbacks.
std::function<void()> integer_hook;
s32 CachedInterpreter::FastInteger(PowerPC::PowerPCState& state, const FastInstructionOperands& op)
{
  ++state.gpr[3];
  if (integer_hook) integer_hook();
  return state.Exceptions & EXCEPTION_DSI ? 0 : sizeof(AnyCallback) + sizeof(op);
}
/* INTEGER */
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_BATCH = 16, DOLPHIN_WEB_DISABLE_WASM_SLOT_ARGUMENT = 32;
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_FP_STATE_LOCALS = 64, DOLPHIN_WEB_DISABLE_WASM_BRANCH_HINTS = 128;
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_STRUCTURAL_HINTS = 256, WASM_FP_STATE_SLOTS = 10;
constexpr u32 WASM_IMPORT_FAST_MELEE_SERVICE_POLL_CALL_INDEX = 18;
constexpr u32 WASM_BATCH_MAX = 64, WASM_BATCH_MIN = 16, WASM_BATCH_MAX_WAIT_SLICES = 2000;
u32 s_wasm_batch_wait_slices = 0;
std::atomic<u32> s_wasm_batch_count{}, s_wasm_batched_block_count{}, s_wasm_batch_fail_count{};
constexpr u32 WASM_FP_STATE_LOCAL_BASE = 41, WASM_BATCH_BODY_CAP = 128;
int DolphinWeb_GroupWasmBatches() { return 1; }
std::vector<u8> module_bytes;
int CompileWasmCachedInterpreterBlockForTest(const std::vector<u8>& bytes, bool cacheable) {
  require(!cacheable, "transient batches must bypass persistent storage");
  module_bytes = bytes;
  return fail_install ? -1 : 1000;
}
#define DOLPHIN_WASM_MEMORY_PAGES 64
#define EM_ASM(code, ...) [](auto...) {}(__VA_ARGS__)
/* BATCH */
#undef EM_ASM
#define __EMSCRIPTEN__ 1
/* EXECUTION */
#undef __EMSCRIPTEN__

namespace fp_test
{
namespace PPCAnalyst
{
struct CodeOp { UGeckoInstruction inst; bool skip = false; std::vector<int> regsOut{}; };
}
using BitSet32 = std::initializer_list<int>;
constexpr u32 SPR_GQR0 = 912, SPR_HID2 = 920;
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_MEM2_DIRECT = 512;
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_FP_MEM_SELECT = 1024;
constexpr u32 DOLPHIN_WEB_DISABLE_WASM_MERGED_FP_GUARDS = 2048;
u32 s_wasm_emit_state_load_u32_count = 0, s_wasm_emit_state_store_u32_count = 0;
/* FP GUARDS */

// Return the last direct host address or the unmasked slow EA. Only the
// actual memory operations are replaced, leaving both bank tests intact.
std::vector<u8> Probe(u32 first, u32 second, bool optimize, u32 msr)
{
  WasmStateLayout layout{};
  layout.ram_base = 0x4000000;
  layout.ram_size_real = 0x1800000;
  layout.exram_base = 0x8000000;
  layout.exram_size_real = 0x4000000;
  const PPCAnalyst::CodeOp ops[] = {{first}, {second}};
  s_gpr_rc = {};
  s_gpr_rc.active = s_gpr_rc.present[3] = true;
  s_fp_state_locals = {};
  s_fp_state_locals.active = true;
  s_fp_state_locals.msr_offset = layout.msr_offset = 128;
  auto& cache = s_fp_state_locals.addresses;
  if (optimize)
    cache.Plan(ops, s_gpr_rc);
  std::vector<u8> body{1, 50, 0x7f};
  EmitLocalGet(body, 0);
  EmitLocalSet(body, WASM_GPR_LOCAL_BASE + 3);
  for (u32 slot = 0; slot < WASM_FP_STATE_SLOTS; ++slot)
  {
    s_fp_state_locals.valid[slot] = true;
    EmitI32Const(body, slot == 0 ? msr : slot == 1 ? 0x80000000 : 0);
    EmitLocalSet(body, WASM_FP_STATE_LOCAL_BASE + slot);
  }
  for (const auto& op : ops)
  {
    const bool paired = op.inst.OPCD == 56 || op.inst.OPCD == 60;
    EmitFpRamPaths(body, layout, op.inst, paired, paired && !op.inst.W ? 8 : 4,
                   [] { require(false, "expected two banks"); },
                   [&](const auto& ram) { EmitLocalGet(body, ram.ram_address_local); EmitLocalSet(body, 2); },
                   [&] { EmitLocalGet(body, 1); EmitLocalSet(body, 2); });
  }
  EmitLocalGet(body, 2);
  body.push_back(0x0b);
  return body;
}
}  // namespace fp_test

struct GateFixture : Fixture
{
  JitBlock *source = nullptr, *target = nullptr;
  explicit GateFixture(bool resolve = true, bool wasm = false) {
    helper_disabled = s_ppc_block_profile_enabled = false; helper_checks = profile_records = s_ppc_profile_total_blocks = 0;
    perf_callback = {}; expected_context_at_profile = nullptr; SConfig::GetInstance().bJITNoBlockLinking = false;
    emitter.js.downcountAmount = 100; target = &emit(0x2000, 2, 512);
    emitter.js.downcountAmount = 7;
    if (wasm) {
      source = &cache.Add(0x1000, 2, storage.data(), storage.data() + 256);
      emitter.js.curBlock = source; emitter.SetCodePtr(source->normalEntry, source->near_end);
      emitter.EmitWasmForTest(false, true, false, true, 0x2000, {}); source->near_end = emitter.GetWritableCodePtr();
      if (resolve) cache.FinalizeLinkRegistration(*source);
    } else {
      source = &cache.Add(0x1000, 2, storage.data(), storage.data() + 256);
      emitter.js.curBlock = source; emitter.SetCodePtr(source->normalEntry, source->near_end);
      emitter.WriteEndBlock(L::Fallthrough(0x2000)); source->near_end = emitter.GetWritableCodePtr();
      if (resolve) cache.FinalizeLinkRegistration(*source);
    }
    emitter.m_ppc_state.pc = 0x1000; emitter.m_ppc_state.npc = 0x2000;
    cache.dispatch_for_test = [&] {
      auto* found = cache.GetBlockFromStartAddress(emitter.m_ppc_state.pc, emitter.m_ppc_state.feature_flags);
      return found ? found->normalEntry : nullptr;
    };
    wasm_call = [](s32, PowerPC::PowerPCState& state) { state.npc = 0x2000; return 0; };
  }
  ~GateFixture() { perf_callback = {}; }
};

int main()
{
  std::vector<u8> fp_module;
  group("FP address reuse preserves guard dependencies and bank checks", [&] {
    using namespace fp_test;
    constexpr u32 lfs = (48u << 26) | (3u << 16), psq = (56u << 26) | (3u << 16);
    std::vector<std::vector<u8>> bodies;
    for (auto [a, b] : {std::pair{lfs, lfs + (4u << 26) + 4}, std::pair{lfs + 0x7ffc, lfs + 0x8000},
                        std::pair{psq + 0x8000, psq}, std::pair{psq + 0x7ff, psq + 0x8800}})
    {
      for (u32 msr : {8192u, 0u, 8193u})
      {
        bodies.push_back(Probe(a, b, false, msr));
        bodies.push_back(Probe(a, b, true, msr));
        require(bodies.back().size() < bodies[bodies.size() - 2].size(), "expected guard reuse");
      }
    }
    fp_module = WrapWasmFunctions(bodies);
    for (u32 other : {psq + 0x1000, psq + (4u << 26), lfs})
      require(Probe(psq, other, true, 8192) == Probe(psq, other, false, 8192), "distinct PSQ predicates");
    require(Probe(lfs, lfs + 1, true, 8192) == Probe(lfs, lfs + 1, false, 8192), "alignment");
    WasmFpAddressCache plan;
    const fp_test::PPCAnalyst::CodeOp changed[] = {{lfs}, {0, false, {3}}, {lfs + 4}};
    plan.Plan(changed, s_gpr_rc);
    require(!plan.bases[3].local, "base overwritten between uses");
    for (bool& present : s_gpr_rc.present)
      present = true;
    const fp_test::PPCAnalyst::CodeOp full[] = {{lfs}, {lfs + 4}};
    plan.Plan(full, s_gpr_rc);
    require(!plan.bases[3].local, "never overwrite a live GPR local");
    std::vector<u8> scratch;
    for (u32 offset : {12u, 128u, SPR_GQR0 * 4, SPR_HID2 * 4})
    {
      Probe(psq, psq + 8, true, 8192);
      auto& base = s_fp_state_locals.addresses.bases[3];
      require(base.tag && base.local == WASM_GPR_LOCAL_BASE, "borrow unused r0 local");
      EmitStateStoreU32Suffix(scratch, offset);
      require(!base.tag, "GPR or guard input write");
    }
    Probe(lfs, lfs + 4, true, 8192);
    EmitRegCacheReloadMask(scratch, {3});
    require(!s_fp_state_locals.addresses.bases[3].tag, "helper output reload");
    Probe(lfs, lfs + 4, true, 8192);
    InvalidateFpStateLocals();
    require(!s_fp_state_locals.addresses.bases[3].tag, "arbitrary helper");
  });
  group("consecutive early FPU and WASM halts cannot reuse the preceding completed descriptor", [] {
    for (bool wasm : {false, true}) for (bool direct : {false, true}) {
      GateFixture f;
      f.cache.EraseSingleBlock(*f.target);
      f.target = &f.cache.Add(0x2000, 2, f.storage.data() + 512, f.storage.data() + 768);
      f.emitter.js.curBlock = f.target; f.emitter.SetCodePtr(f.target->normalEntry, f.target->near_end);
      PowerPC::PowerPCManager manager{&f.emitter.m_ppc_state};
      if (wasm) f.emitter.EmitWasmForTest(false, true, false, true, 0x2000, {});
      else {
        f.emitter.Write(CachedInterpreter::CheckFPU, CachedInterpreter::CheckHaltOperands{manager, 0x2000, 30});
        f.emitter.WriteEndBlock(L::Fallthrough(0x2000));
        f.emitter.m_ppc_state.msr.FP = false;
      }
      f.target->near_end = f.emitter.GetWritableCodePtr(); f.cache.FinalizeLinkRegistration(*f.target);
      f.emitter.m_ppc_state.downcount = 70; f.emitter.native_direct_wasm = direct;
      unsigned halted_calls = 0;
      wasm_call = [&](s32, PowerPC::PowerPCState& state) { ++halted_calls; state.pc = state.npc = 0x2000; state.downcount -= 30; return 1; };
      f.emitter.ExecuteOneBlock();
      require(f.emitter.m_ppc_state.downcount == -27 && f.emitter.m_ppc_state.effects.size() == 1,
              "three early returns preserve completed guest work and omit terminal accounting");
      require(f.cache.dispatch_calls == 3, "each redispatch after no-publisher block must fall back instead of borrowing old link");
      if (wasm) require(halted_calls == 3, "bounded repeated WASM halt case");
      require(L::active_context == nullptr, "consecutive halt path closes outer scope");
    }
  });
  group("each chained BeginBlock captures fresh epoch and feature key with stable TLS identity", [] {
    for (unsigned mode = 0; mode < 3; ++mode) {
      Fixture f; helper_disabled = s_ppc_block_profile_enabled = false; perf_callback = {};
      const u32 later_features = mode != 1 ? 4 : 2;
      f.emitter.js.downcountAmount = 100; f.emit(0x3000, later_features, 1024);
      f.emitter.js.downcountAmount = 7;
      f.emit(0x2000, later_features, 512, L::Fallthrough(0x3000));
      f.emit(0x1000, 2, 0, L::Fallthrough(0x2000));
      auto& unrelated = f.emit(0x4000, 2, 1536);
      auto& state = f.emitter.m_ppc_state; state.pc = 0x1000; state.npc = 0x2000;
      f.cache.dispatch_for_test = [&] { auto* b = f.cache.GetBlockFromStartAddress(state.pc, state.feature_flags); return b ? b->normalEntry : nullptr; };
      const L::Context* installed = nullptr; unsigned calls = 0;
      perf_callback = [&] {
        auto* context = L::active_context;
        require(context && context->owner == &f.cache && context->state == &state,
                "every block retains current cache/PPC owner identity");
        require(context->completed == nullptr, "completion must be cleared before each actual callback begins");
        if (!installed) installed = context; else require(installed == context, "successful chaining retains a single installed TLS scope");
        require(context->epoch == f.cache.StaticLinkEpoch() && context->features == state.feature_flags,
                "new block must capture current epoch and complete feature key");
        if (++calls == 1) {
          state.feature_flags = later_features; state.npc = 0x3000;
          if (mode != 0) f.cache.EraseSingleBlock(unrelated);
        }
      };
      f.emitter.ExecuteOneBlock(); perf_callback = {};
      require(calls == 3 && f.cache.dispatch_calls == 2, "source mismatch falls back once, then fresh target context links onward");
      require(state.pc == 0x3000 && state.downcount == -14 && L::active_context == nullptr,
              "three-block accounting and final closure");
    }
  });
  group("nested lean execution restores parent TLS before child miss or profiler callbacks", [] {
    for (bool miss : {false, true}) {
      GateFixture outer, child;
      if (miss) child.cache.EraseSingleBlock(*child.target);
      bool entered_child = false; const L::Context* parent = nullptr;
      perf_callback = [&] {
        if (L::active_context && L::active_context->state == &child.emitter.m_ppc_state) {
          require(L::active_context->owner == &child.cache && L::active_context != parent, "child context owns child cache/state");
          return;
        }
        if (entered_child) return;
        entered_child = true; parent = L::active_context;
        require(parent && parent->owner == &outer.cache, "outer owner installed");
        child.emitter.expected_context_at_jit = parent;
        expected_context_at_profile = parent;
        if (!miss) { s_ppc_block_profile_enabled = true; s_ppc_profile_total_blocks = PPC_PROFILE_SAMPLE_MASK; }
        child.emitter.ExecuteOneBlock();
        s_ppc_block_profile_enabled = false; expected_context_at_profile = nullptr;
        require(L::active_context == parent && parent->owner == &outer.cache,
                "nested return restores parent's active identity");
      };
      outer.emitter.ExecuteOneBlock(); perf_callback = {};
      require(entered_child && outer.cache.dispatch_calls == 1 && outer.emitter.m_ppc_state.downcount == -7,
              "child completion cannot replace parent's successful descriptor");
      require(child.emitter.jit_calls == (miss ? 1u : 0u), "nested miss behavior");
      if (!miss) require(profile_records == 1, "child profiler ran after closing child scope");
      require(L::active_context == nullptr, "outer closes after nested work");
    }
  });
  group("callback unwind closes lean scope and cannot leak completion into later execution", [] {
    GateFixture f; bool threw = false;
    perf_callback = [] { throw std::runtime_error("callback unwind fixture"); };
    try { f.emitter.ExecuteOneBlock(); } catch (const std::runtime_error& e) { threw = std::string(e.what()) == "callback unwind fixture"; }
    perf_callback = {};
    require(threw && L::active_context == nullptr, "unwind restores TLS via scope destructor");
    f.emitter.m_ppc_state = {}; f.emitter.m_ppc_state.pc = 0x1000; f.emitter.m_ppc_state.npc = 0x2000;
    f.cache.dispatch_calls = 0; f.emitter.ExecuteOneBlock();
    require(f.cache.dispatch_calls == 1 && f.emitter.m_ppc_state.downcount == -7 && L::active_context == nullptr,
            "fresh execution works after an abandoned scope");
  });
  group("actual outer loop uses linked next entry without changing PPC accounting", [] {
    PowerPC::PowerPCState reference;
    for (bool resolve : {false, true}) {
      GateFixture f(resolve); f.emitter.ExecuteOneBlock();
      require(f.cache.dispatch_calls == (resolve ? 1u : 2u), "link changes only the post-block Dispatch lookup");
      require(f.emitter.m_ppc_state.pc == 0x2000 && f.emitter.m_ppc_state.downcount == -7, "both original accounting callbacks executed");
      require(f.emitter.jit_calls == 0 && L::active_context == nullptr, "normal completion closes context");
      if (!resolve) reference = f.emitter.m_ppc_state; else require(reference == f.emitter.m_ppc_state, "linked and fallback PPC state differ");
    }
    for (bool disabled : {false, true}) for (bool invalidate : {false, true})
    for (unsigned tail = 0; tail < 4; ++tail) {
      GateFixture f(false);
      auto& cpu = f.emitter;
      auto& state = cpu.m_ppc_state;
      PowerPC::PowerPCManager manager{&state};
      auto& block = *f.source;
      block.linkData.clear();
      cpu.js.curBlock = &block;
      cpu.SetCodePtr(block.normalEntry, f.storage.data() + 256);
      CachedInterpreter::FastInstructionOperands first{manager, 0x1000, UGeckoInstruction(0)};
      cpu.Write(CachedInterpreter::FastInteger, first);
      if (tail == 0) {
        CachedInterpreter::IntSequenceOperands seq{first, 0x100c, {}};
        seq.src = 3; seq.dst = 4; seq.immediate = 9;
        seq.end = {7, 3, 2, L::Fallthrough(0x2000)};
        auto* op = reinterpret_cast<CachedInterpreter::IntSequenceOperands*>(
            cpu.GetWritableCodePtr() + sizeof(CachedInterpreter::AnyCallback));
        cpu.Write(CachedInterpreter::FastIntSequence, seq);
        cpu.RegisterStaticExitLinks(&op->end.links);
      } else {
        cpu.Write(CachedInterpreter::FastBranch, CachedInterpreter::FastInstructionOperands{
            manager, 0x1004, UGeckoInstruction(0x48000ffc)});
        if (tail == 2) {
          state.msr.FP = false;
          cpu.Write(CachedInterpreter::CheckFPU, CachedInterpreter::CheckHaltOperands{manager, 0x1004, 7});
        }
        cpu.WriteEndBlock(L::Fallthrough(0x2000));
      }
      block.near_end = cpu.GetWritableCodePtr();
      f.cache.FinalizeLinkRegistration(block);
      integer_disabled = disabled;
      integer_hook = [&] {
        require(L::active_context && (L::active_context->epoch != 0) == disabled, "dispatch arm");
        if (invalidate) f.cache.AdvanceStaticLinkEpoch();
        if (tail == 3) { state.Exceptions |= EXCEPTION_DSI; state.pc = state.npc = 0x2000; }
      };
      cpu.ExecuteOneBlock();
      integer_hook = {}; integer_disabled = false;
      require(state.gpr[3] == 1 && state.gpr[4] == (tail == 0 ? 10u : 0u), "integer prefix once");
      require(state.pc == 0x2000 && state.downcount == (tail == 3 ? 0 : -7) &&
              state.effects.size() == (tail >= 2 ? 1u : 2u),
              "integer terminal accounting");
      require(f.cache.dispatch_calls == (invalidate || tail >= 2 ? 2u : 1u), "original epoch across prefix");
    }
  });
  group("actual SingleStep preserves timing advance and never redispatches", [] {
    GateFixture f; f.emitter.SingleStep();
    require(f.emitter.m_system.timing.advances == 1 && f.cache.dispatch_calls == 1, "SingleStep advance/dispatch contract");
    require(f.emitter.m_ppc_state.downcount == 93 && f.emitter.m_ppc_state.effects.size() == 1, "SingleStep executes exactly one block");
    require(helper_checks == 0, "allow=false short circuits helper policy check");
  });
  group("original disabled profiler downcount and CPU-state gates retain short circuit", [] {
    void* protected_state = TestProtectedPage();
    require(protected_state != nullptr, "protected CPU-state page");
    for (unsigned mode = 0; mode < 6; ++mode) {
      GateFixture f;
      if (mode < 4) f.emitter.m_system.cpu.pointer = static_cast<const CPU::State*>(protected_state);
      if (mode == 1) helper_disabled = true;
      if (mode == 2) { s_ppc_block_profile_enabled = true; s_ppc_profile_total_blocks = PPC_PROFILE_SAMPLE_MASK; }
      if (mode == 3) f.emitter.m_ppc_state.downcount = 7;
      if (mode == 4) f.emitter.m_system.cpu.state = CPU::State::Stepping;
      if (mode == 5) f.emitter.m_system.cpu.state = CPU::State::PowerDown;
      f.emitter.ExecuteOneBlock(mode != 0);
      require(f.cache.dispatch_calls == 1 && f.emitter.m_ppc_state.effects.size() == 1, "disabled/stopped gate chained a second block");
      require(helper_checks == (mode ? 1u : 0u), "policy short-circuit call count");
      if (mode == 2) require(profile_records == 1, "profiler still records original one-block sample");
      require(L::active_context == nullptr, "non-redispatch exit restores context");
    }
    require(TestFreeProtectedPage(protected_state) != 0, "release protected page");
  });
  group("debug branchwatch profiling and no-link settings retain ordinary fallback", [] {
    for (unsigned mode = 0; mode < 4; ++mode) {
      GateFixture f;
      f.emitter.debug = mode == 0; f.emitter.branchwatch = mode == 1; f.emitter.profiling = mode == 2;
      SConfig::GetInstance().bJITNoBlockLinking = mode == 3;
      f.emitter.ExecuteOneBlock();
      require(f.cache.dispatch_calls == 2 && f.emitter.m_ppc_state.downcount == -7, "conservative link gate changes lookup only");
    }
  });
  group("actual miss path closes source scope before Jit", [] {
    GateFixture f; f.cache.EraseSingleBlock(*f.target); f.emitter.ExecuteOneBlock();
    require(f.emitter.jit_calls == 1 && f.emitter.jit_pc == 0x2000 && f.cache.dispatch_calls == 2, "uncached successor keeps original compile/miss path");
    require(L::active_context == nullptr, "miss leaves no context");
  });
  group("source and target invalidation during actual terminal accounting cannot consume stale cells", [] {
    for (bool source : {false, true}) {
      GateFixture f; bool once = false;
      perf_callback = [&] {
        if (once) return; once = true;
        if (source) {
          int nested_state = 0;
          { L::Scope nested(&f.cache, &nested_state, f.cache.StaticLinkEpoch(), 2);
            f.cache.EraseSingleBlock(*f.source);
            f.emitter.js.downcountAmount = 7; f.source = &f.emit(0x1000, 2, 0, L::Fallthrough(0x2000));
            L::Publish(&nested_state, &f.descriptor(*f.source)); }
        } else f.cache.EraseSingleBlock(*f.target);
      };
      f.emitter.ExecuteOneBlock();
      require(f.cache.dispatch_calls == 2, "destroy epoch must force ordinary lookup");
      require(f.emitter.jit_calls == (source ? 0u : 1u), "valid replacement target versus erased target");
      require(L::active_context == nullptr, "invalidation path restores context");
    }
  });
  group("actual callback loop stops at early FPU failure without borrowing later terminal", [] {
    GateFixture f(false); auto& state = f.emitter.m_ppc_state; state.msr.FP = false;
    PowerPC::PowerPCManager manager{&state}; f.source->linkData.clear();
    f.emitter.js.curBlock = f.source; f.emitter.SetCodePtr(f.source->normalEntry, f.storage.data() + 256);
    f.emitter.Write(CachedInterpreter::CheckFPU, CachedInterpreter::CheckHaltOperands{manager, 0x1000, 7});
    f.emitter.WriteEndBlock(L::Fallthrough(0x2000)); f.source->near_end = f.emitter.GetWritableCodePtr();
    f.cache.FinalizeLinkRegistration(*f.source); f.emitter.ExecuteOneBlock();
    require(state.pc == 0x2000 && state.downcount == -7 && state.effects.size() == 1, "early FPU path preserves original execution/accounting");
    require(f.cache.dispatch_calls == 2, "coincidentally matching exception PC requires ordinary dispatch");
    require(L::active_context == nullptr, "FPU early path closes context");
  });
  group("folded lwz preserves dependencies and fault PCs in both dispatch paths", [] {
    for (bool generic : {false, true}) for (bool tagged : {false, true})
    for (u32 fault : {0u, 1u, 2u, 3u}) {
      GateFixture f(false);
      auto& cpu = f.emitter;
      auto& state = cpu.m_ppc_state;
      PowerPC::PowerPCManager manager{&state};
      auto& sys = Core::System::GetInstance();
      sys.mmu.state = &state;
      state.gpr[3] = fault == 1 ? 0x800007ff : 0x80000004;
      const u32 original = state.gpr[3];
      if (fault == 3) state.Exceptions = EXCEPTION_DSI;
      state.gpr[4] = 99;
      state.lr = 0x1234;
      WriteRamU32BE(sys.memory.ram.data(), 4, fault == 2 ? 0x90000804 : 0x90000008);
      WriteRamU32BE(sys.memory.exram.data(), 4, 42);
      auto& block = *f.source;
      block.linkData.clear();
      cpu.js.curBlock = &block;
      cpu.SetCodePtr(block.normalEntry, f.storage.data() + 256);
      using Op = CachedInterpreter::FastInstructionOperands;
      const u32 lwz = (tagged ? 48u : 32u) << 26;
      cpu.Write(CachedInterpreter::FastInteger, Op{manager, 0x1000, lwz | 0x630000});
      cpu.Write(CachedInterpreter::FastInteger, Op{manager, 0x1004, lwz | 0x83fffc});
      cpu.Write(CachedInterpreter::FastBranch, Op{manager, 0x1008, 0x48000ff9});
      lwz_disabled = true;
      require(!cpu.TryWriteIntSequence(2), "disabled loads stay separate");
      lwz_disabled = false;
      require(cpu.TryWriteIntSequence(2) && !cpu.HasWriteFailed(), "fold both loads and bl");
      block.near_end = cpu.GetWritableCodePtr();
      f.cache.FinalizeLinkRegistration(block);
      integer_disabled = generic;
      cpu.ExecuteOneBlock();
      integer_disabled = false;
      sys.mmu.state = nullptr;
      const u32 expected = !fault ? 0x90000008 : fault == 2 ? 0x90000804 : original;
      require(state.gpr[3] == expected &&
              state.gpr[4] == (fault ? 99u : 42u), "stop at first fault and preserve prior writes");
      require(manager.fault_pc == (!fault ? 0u : fault == 2 ? 0x1004u : 0x1000u) &&
              state.lr == (fault ? 0x1234u : 0x100cu), "fault PC and link register");
      require(state.downcount == (fault ? 0 : -7) && state.effects.size() == (fault ? 1u : 2u) &&
              f.cache.dispatch_calls == (fault ? 2u : 1u), "only normal completion links and charges");
    }
  });
  group("body sharing preserves literals and callback identity across promotion and reset", [] {
    GateFixture f;
    using Op = CachedInterpreter::WasmBlockOperands;
    alignas(16) std::array<u8, 4096> code{};
    f.emitter.SetCodePtr(code.data(), code.data() + code.size());
    auto queue = [&](int handle, u32 pc, u32 displacement, bool full) {
      auto* raw = f.emitter.GetWritableCodePtr() + sizeof(CachedInterpreter::AnyCallback);
      f.emitter.Write(CachedInterpreter::RunWasmBlock,
                      Op{handle, pc, 7, 3, 2, full, L::Fallthrough(pc)});
      auto& body = s_wasm_block_bodies[handle];
      EmitI32Const(body, pc);
      EmitI32Const(body, displacement);
      body.push_back(0x6a);
      s_wasm_batch_pending.emplace_back(raw, handle);
      return reinterpret_cast<Op*>(raw);
    };
    auto drain = [&] {
      module_bytes.clear();
      s_wasm_batch_wait_slices = WASM_BATCH_MAX_WAIT_SLICES - 1;
      f.emitter.MaybeBuildWasmBatch();
      require(s_wasm_batch_pending.empty(), "drain pending promotions");
    };
    auto* a = queue(1, 0x80001000, -4u, true);
    auto* b = queue(2, 0x80002000, 128, false);
    auto* c = queue(3, 0x80003000, 0, true);
    s_wasm_block_bodies[3].back() = 0x6b;  // Distinct opcode after two literals.
    auto* stale = queue(4, 0x80004000, 0, true);
    stale->handle = 99;
    drain();
    auto& pool = *f.emitter.m_wasm_templates;
    require(stale->handle == 99 && pool.used == 3 && pool.targets.size() == 2,
            "recycled record skipped and only equivalent bodies shared");
    require(a->handle == 1000 && b->handle == 1000 && (a->batch_slot & 63) == 0 &&
            (b->batch_slot & 63) == 0 && (c->batch_slot & 63) == 1,
            "one case for two records and a second for the different body");
    require(a->batch_slot != b->batch_slot && a->batch_slot ==
            static_cast<u32>(reinterpret_cast<std::uintptr_t>(pool.rows[0].data())) &&
            pool.rows[0][0] == 0x80001000 && pool.rows[0][1] == -4u &&
            pool.rows[1][0] == 0x80002000 && pool.rows[1][1] == 128,
            "tagged row addresses preserve signed and multi-byte literals");
    require((a->hits & Op::SLOT_WITH_COUNTS) && b->hits == Op::SLOT_ONLY &&
            a->links.cells[0].pc != b->links.cells[0].pc,
            "prefix and full record keep their own accounting and cells");
    const std::vector<u8> loads{0x20, 51, 0x28, 2, 0, 0x20, 51, 0x28, 2, 4, 0x6a, 0x0f};
    require(std::search(module_bytes.begin(), module_bytes.end(), loads.begin(), loads.end()) !=
            module_bytes.end(), "compiled template uses ordered row loads");
    f.emitter.ResetWasmBatches(false);
    auto* d = queue(5, 0x80005000, 7, true);
    drain();
    require(module_bytes.empty() && d->handle == a->handle && pool.used == 4 &&
            pool.rows[0][1] == -4u && pool.records == 4 && pool.cases == 2 && pool.functions == 1,
            "all-hit promotion reuses code without overwriting live rows");
    auto* e = queue(6, 0x80006000, 8, true);
    s_wasm_block_bodies[6].push_back(0x45);
    fail_install = true;
    drain();
    fail_install = false;
    require(e->handle == 6 && pool.used == 4 && pool.targets.empty() && pool.rows[0][1] == -4u,
            "failed install publishes nothing and retains old rows");
    sharing_disabled = true;
    auto* legacy = queue(7, 0x80007000, 9, true);
    drain();
    sharing_disabled = false;
    require(!module_bytes.empty() && legacy->batch_slot == 0 && pool.used == 4,
            "disabled promotion uses ordinary slots");
    pool.used = pool.rows.size();
    auto* capped = queue(8, 0x80008000, 10, true);
    drain();
    require(capped->batch_slot == 0 && pool.targets.empty(), "full pool falls back");
    f.emitter.ClearCache();
    require(!pool.used && !pool.records && pool.targets.empty() && pool.rows[0][1] == -4u,
            "full clear allows row reuse only at the next promotion");

    WasmBodyTemplate shape;
    std::vector<u8> embedded{0x44, 0x41, 0x80, 0x80, 0x80, 0x80, 0x78, 0, 0, 0x1a, 0x41, 0};
    require(!ScanWasmBody(embedded, nullptr, &shape), "skip opcodes inside f64 immediates");
    std::vector<u8> swapped;
    EmitI32Const(swapped, 0x80001000);
    EmitLocalSet(swapped, 2);
    SwapTest::mask = 0;
    SwapTest::EmitBswap32FromLocal(swapped, 2);
    require(ScanWasmBody(swapped, nullptr, &shape) && shape.count == 1, "scan rotated XOR swap");
    WasmBodyTemplate too_many;
    std::vector<u8> overflow;
    for (int i = 0; i < 17; ++i) {
      EmitI32Const(overflow, 0x80000000u + i);
      if (i < 16) overflow.push_back(0x1a);
    }
    require(!ScanWasmBody(overflow, nullptr, &too_many), "oversized literal lists require a private case");
  });
  group("generic and direct-WASM callback dispatch both publish only normal terminal completion", [] {
    for (u32 max_functions : {1u, 4u, 8u})
    for (u32 queued : {17u, 35u, 49u, 63u, 64u, 65u, 80u, 97u, 112u, 126u, 127u, 128u, 129u}) {
      const u32 limit = max_functions == 8 ? 128u : 64u;
      if (queued > limit + 1) continue;
      const u32 count = std::min(queued, limit);
      const bool mixed = queued == 126;  // 63 private cases, then 63 instances of one template.
      GateFixture f;
      groups_disabled = max_functions == 1;
      large_groups_disabled = max_functions == 4;
      module_bytes.clear();
      alignas(16) std::array<u8, 16384> code{};
      using Op = CachedInterpreter::WasmBlockOperands;
      std::vector<Op*> records;
      f.emitter.SetCodePtr(code.data(), code.data() + code.size());
      for (u32 i = 0; i < queued; ++i) {
        auto* raw = f.emitter.GetWritableCodePtr() + sizeof(CachedInterpreter::AnyCallback);
        const int h = static_cast<int>(i + 1);
        f.emitter.Write(CachedInterpreter::RunWasmBlock, Op{h, 0x2000, 7, 3, 2, 1});
        require(!f.emitter.HasWriteFailed(), "batch fixture storage");
        records.push_back(reinterpret_cast<Op*>(raw));
        EmitI32Const(s_wasm_block_bodies[h], mixed && i >= 63 ? 0x80000000u + i : i);
        if (queued == 129 && i == 70)
          s_wasm_batch_pending.emplace_back(raw, 1);  // recycled record, old body still present
        s_wasm_batch_pending.emplace_back(raw, h);
      }
      const u32 due = groups_disabled || count == limit ? 1 :
                      count >= 64 ? 500 : WASM_BATCH_MAX_WAIT_SLICES;
      for (u32 slice = 1; slice < due; ++slice) {
        f.emitter.MaybeBuildWasmBatch();
        require(module_bytes.empty(), "partial group promoted early");
      }
      f.emitter.MaybeBuildWasmBatch();
      require(s_wasm_batch_wait_slices == 0, "promotion resets queue age");
      const u32 distinct = mixed ? 64 : count;
      const u8 functions = groups_disabled ? 1 : static_cast<u8>(distinct / 16);
      std::vector<u8> section{7, static_cast<u8>(5 * functions), functions, 1, 'f', 0, 19};
      for (u8 j = 1; j < functions; ++j)
        section.insert(section.end(), {2, 'f', static_cast<u8>('0' + j), 0, static_cast<u8>(19 + j)});
      require(std::search(module_bytes.begin(), module_bytes.end(), section.begin(), section.end()) !=
              module_bytes.end(), "numbered exports follow helper imports");
      for (u32 i = 0; i < count; ++i) {
        const u32 index = std::min(i, distinct - 1);
        const u32 j = ((index + 1) * functions - 1) / distinct;
        const u32 row = mixed && i >= 63 ? static_cast<u32>(reinterpret_cast<std::uintptr_t>(
            f.emitter.m_wasm_templates->rows[i - 63].data())) : 0;
        require(records[i]->handle == 1000 + static_cast<int>(j) &&
                records[i]->Argument(99) == static_cast<int>(row | (index - j * distinct / functions)),
                "consecutive handles and local slots");
      }
      if (queued > count) {
        require(s_wasm_batch_pending.size() == 1 && s_wasm_block_bodies.size() == 1 &&
                records.back()->handle == static_cast<int>(queued), "leave the excess record queued");
        s_wasm_batch_wait_slices = WASM_BATCH_MAX_WAIT_SLICES - 1;
        f.emitter.MaybeBuildWasmBatch();
        require(records.back()->handle == 1000 && records.back()->Argument(99) == 0,
                "the next module starts at slot zero");
      }
      require(s_wasm_block_bodies.empty() && s_wasm_batch_pending.empty(), "promotion consumes inputs");
    }
    groups_disabled = large_groups_disabled = false;
    enum class Exit { Normal, Halt, Invalidate, Features, Stop };
    for (bool slot : {false, true}) for (bool disabled : {false, true})
    for (Exit exit : {Exit::Normal, Exit::Halt, Exit::Invalidate,
                      Exit::Features, Exit::Stop}) {
      GateFixture f(true, true);
      fused_disabled = disabled;
      auto* op = reinterpret_cast<CachedInterpreter::WasmBlockOperands*>(
          f.source->normalEntry + sizeof(CachedInterpreter::AnyCallback));
      op->hits = WASM_BATCH_HIT_THRESHOLD;
      op->batch_slot = 9;
      if (slot) op->UseSlotArgument();
      const u32 initial = op->hits;
      require(op->Argument(42) == (slot ? 9 : 42), "slot versus state argument");
      s_wasm_batch_slot = 77;
      const u32 runs = s_wasm_block_run_count;
      wasm_call = [&](s32 handle, PowerPC::PowerPCState& state) {
        require(handle == 1 && s_wasm_batch_slot == (slot && !disabled ? 77u : 9u),
                "only packed fused calls skip the global slot");
        require(L::active_context && (L::active_context->epoch != 0) == disabled,
                "only the original path begins a TLS block on first entry");
        if (exit == Exit::Invalidate) f.cache.AdvanceStaticLinkEpoch();
        if (exit == Exit::Features) state.feature_flags = 3;
        if (exit == Exit::Stop) f.emitter.m_system.cpu.state = CPU::State::PowerDown;
        state.pc = state.npc = 0x2000;
        return exit == Exit::Halt ? 1 : 0;
      };
      f.emitter.ExecuteOneBlock();
      fused_disabled = false;
      require(s_wasm_block_run_count == runs + 1 && op->hits == initial,
              "one warm invocation without another tier-up");
      const bool stop = exit == Exit::Stop || exit == Exit::Features;
      require(f.cache.dispatch_calls == (exit == Exit::Normal || exit == Exit::Stop ? 1u : 2u),
              "warm link gates");
      require(f.emitter.jit_calls == (exit == Exit::Features ? 1u : 0u), "warm feature miss");
      require(f.emitter.m_ppc_state.downcount == (stop ? 93 : exit == Exit::Halt ? 0 : -7),
              "warm accounting");
      if (exit != Exit::Halt)
        require(!f.emitter.m_ppc_state.effects.empty() &&
                f.emitter.m_ppc_state.effects.front() == "perf:7:3:2", "warm perf counters");
      require(L::active_context == nullptr, "warm loop restores TLS");
    }
    for (bool full : {false, true}) {
      GateFixture f(true, true);
      auto* op = reinterpret_cast<CachedInterpreter::WasmBlockOperands*>(
          f.source->normalEntry + sizeof(CachedInterpreter::AnyCallback));
      op->end_block = full;
      op->batch_slot = 63;
      if (full) op->num_fp_inst = 256;
      op->UseSlotArgument();
      require(op->hits == CachedInterpreter::WasmBlockOperands::SLOT_ONLY &&
              op->Argument(42) == 63, "prefix or wide counts require unpacked slot entry");
      if (full) {
        f.emitter.ExecuteOneBlock();
        const auto& effects = f.emitter.m_ppc_state.effects;
        require(!effects.empty() && effects.front() == "perf:7:3:256", "wide counts preserved");
      }
    }
    for (bool direct : {false, true}) for (bool halted : {false, true}) {
      GateFixture f(true, true); f.emitter.native_direct_wasm = direct;
      wasm_call = [halted](s32, PowerPC::PowerPCState& state) { state.pc = state.npc = 0x2000; return halted ? 1 : 0; };
      f.emitter.ExecuteOneBlock();
      require(f.cache.dispatch_calls == (halted ? 2u : 1u), "WASM halt must not produce a linked hit at matching PC");
      require(f.emitter.m_ppc_state.downcount == (halted ? 0 : -7), "WASM halted/normal accounting retained");
      require(L::active_context == nullptr, "direct/generic loop closes context");
    }
  });
  std::cout << "{\"fpModule\":[";
  for (std::size_t i = 0; i < fp_module.size(); ++i)
    std::cout << (i ? "," : "") << unsigned(fp_module[i]);
  std::cout << "],\"passed\":["; for (std::size_t i = 0; i < passed.size(); ++i) { if (i) std::cout << ','; std::cout << std::quoted(passed[i]); }
  std::cout << "],\"failed\":["; for (std::size_t i = 0; i < failed.size(); ++i) { if (i) std::cout << ','; std::cout << std::quoted(failed[i]); }
  std::cout << "]}\n"; return failed.empty() ? 0 : 1;
}
