// The proxy resolves host names with dns.lookup(), which runs on libuv's threadpool, and libuv lets only half of
// the pool resolve at once: with the default 4 threads, two slow lookups hold up every other host. 16 threads allow
// 8 lookups at once. The pool reads this once, when it starts, so it must be set before anything uses the pool.
process.env.UV_THREADPOOL_SIZE ||= '16';
