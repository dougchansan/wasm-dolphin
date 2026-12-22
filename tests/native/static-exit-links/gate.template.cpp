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
bool groups_disabled = false;
bool integer_disabled = false;
bool fused_disabled = false;
bool DolphinWebHelperDisabled(u32 bit) {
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
constexpr u32 EXCEPTION_DSI = 16;
// The fixture has no MMU. Stand in for an integer operation that can stop or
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
int DolphinWeb_GroupWasmBatches() { return 1; }
std::vector<u8> module_bytes;
int CompileWasmCachedInterpreterBlockForTest(const std::vector<u8>& bytes, bool cacheable) {
  require(!cacheable, "transient batches must bypass persistent storage");
  module_bytes = bytes;
  return 1000;
}
#define DOLPHIN_WASM_MEMORY_PAGES 64
#define EM_ASM(...) ((void)0)
/* BATCH */
#undef EM_ASM
#define __EMSCRIPTEN__ 1
/* EXECUTION */
#undef __EMSCRIPTEN__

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
  group("generic and direct-WASM callback dispatch both publish only normal terminal completion", [] {
    for (bool disabled : {false, true}) for (u32 count : {17u, 35u, 49u, 64u}) {
      GateFixture f;
      groups_disabled = disabled;
      module_bytes.clear();
      alignas(16) std::array<u8, 8192> code{};
      using Op = CachedInterpreter::WasmBlockOperands;
      std::vector<Op*> records;
      f.emitter.SetCodePtr(code.data(), code.data() + code.size());
      for (u32 i = 0; i < count; ++i) {
        auto* raw = f.emitter.GetWritableCodePtr() + sizeof(CachedInterpreter::AnyCallback);
        const int h = static_cast<int>(i + 1);
        f.emitter.Write(CachedInterpreter::RunWasmBlock, Op{h, 0x2000, 7, 3, 2, 1});
        records.push_back(reinterpret_cast<Op*>(raw));
        s_wasm_block_bodies[h] = {0x41, static_cast<u8>(i)};
        s_wasm_batch_pending.emplace_back(raw, h);
      }
      f.emitter.MaybeBuildWasmBatch();
      if (!disabled && count < 64) {
        require(module_bytes.empty(), "hold a partial module until timeout");
        s_wasm_batch_wait_slices = WASM_BATCH_MAX_WAIT_SLICES - 1;
        f.emitter.MaybeBuildWasmBatch();
      }
      const u8 functions = disabled ? 1 : static_cast<u8>(count / 16);
      std::vector<u8> section{7, static_cast<u8>(5 * functions), functions, 1, 'f', 0, 19};
      for (u8 j = 1; j < functions; ++j)
        section.insert(section.end(), {2, 'f', static_cast<u8>('0' + j), 0, static_cast<u8>(19 + j)});
      require(std::search(module_bytes.begin(), module_bytes.end(), section.begin(), section.end()) !=
              module_bytes.end(), "numbered exports follow helper imports");
      for (u32 i = 0; i < count; ++i) {
        const u32 j = ((i + 1) * functions - 1) / count;
        require(records[i]->handle == 1000 + static_cast<int>(j) &&
                records[i]->Argument(99) == static_cast<int>(i - j * count / functions),
                "consecutive handles and local slots");
      }
      require(s_wasm_block_bodies.empty() && s_wasm_batch_pending.empty(), "promotion consumes inputs");
    }
    groups_disabled = false;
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
  std::cout << "{\"passed\":["; for (std::size_t i = 0; i < passed.size(); ++i) { if (i) std::cout << ','; std::cout << std::quoted(passed[i]); }
  std::cout << "],\"failed\":["; for (std::size_t i = 0; i < failed.size(); ++i) { if (i) std::cout << ','; std::cout << std::quoted(failed[i]); }
  std::cout << "]}\n"; return failed.empty() ? 0 : 1;
}
