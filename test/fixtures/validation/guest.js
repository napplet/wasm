import wabt from 'wabt';

const compiler = wabt();

export async function guestBytes({
  imports = '',
  memory = '(memory (export "memory") 1 1024)',
  alloc = '(func (export "napplet_alloc") (param i32) (result i32) i32.const 0)',
  receive = '(func (export "napplet_receive") (param i32 i32 i32))',
  extra = '',
} = {}, binaryOptions = {}) {
  const wat = `(module ${imports} ${memory} ${alloc} ${receive} ${extra})`;
  const mod = (await compiler).parseWat('guest.wat', new TextEncoder().encode(wat), { threads: true, memory64: true });
  try {
    return mod.toBinary(binaryOptions).buffer;
  } finally {
    mod.destroy();
  }
}
