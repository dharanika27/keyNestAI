from slowapi import Limiter
from slowapi.util import get_remote_address

# key_style="endpoint" keys each bucket by route function, not request URL.
# With URL keys, record-specific paths (PUT and DELETE on /records/{id}) would
# each get a separate budget per record, letting a user bypass limits by
# spreading writes across record IDs.
limiter = Limiter(key_func=get_remote_address, storage_uri="memory://", key_style="endpoint")
