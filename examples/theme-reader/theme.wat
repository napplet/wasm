(module
  (import "napplet_v1" "send" (func $send (param i32 i32) (result i32)))
  (memory (export "memory") 129 129)
  (data (i32.const 0) "\a2\64type\69theme.get\62id\62q1")
  (func (export "napplet_alloc") (param i32) (result i32)
    i32.const 32)
  (func (export "napplet_receive") (param $kind i32) (param i32) (param i32)
    local.get $kind
    i32.eqz
    if
      i32.const 0
      i32.const 22
      call $send
      drop
    end))
