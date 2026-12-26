# Drops the cached pages of every file under the given paths, so the next read comes from the disk.
# Prints {"files": n, "cached": files whose first page is still in memory}. Files up to one page are not
# counted as cached: btrfs keeps the smallest ones inside its metadata, which only root can drop.
import json, os, sys

files = cached = 0
for root in sys.argv[1:]:
    paths = [root] if os.path.isfile(root) else (
        os.path.join(folder, name) for folder, _, names in os.walk(root) for name in names
    )
    for path in paths:
        if os.path.islink(path) or not os.path.isfile(path):
            continue
        fd = os.open(path, os.O_RDONLY)
        try:
            os.posix_fadvise(fd, 0, 0, os.POSIX_FADV_DONTNEED)
            files += 1
            if os.fstat(fd).st_size > 4096:
                try:
                    os.preadv(fd, [bytearray(1)], 0, os.RWF_NOWAIT)
                    cached += 1
                except BlockingIOError:
                    pass
        finally:
            os.close(fd)
print(json.dumps({"files": files, "cached": cached}))
