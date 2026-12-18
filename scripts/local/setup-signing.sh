#!/bin/zsh
source "${0:A:h}/common.sh"

KEYCHAIN="$HOME/Library/Keychains/login.keychain-db"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

test_sign() {
  cp /usr/bin/true "$WORK/probe"
  codesign --force --timestamp=none --sign "$SIGN_IDENTITY" "$WORK/probe" 2>"$WORK/codesign.err"
}

if security find-certificate -c "$SIGN_IDENTITY" "$KEYCHAIN" >/dev/null 2>&1; then
  log "\"$SIGN_IDENTITY\" already exists in your login keychain"
else
  log "Creating a self-signed code signing certificate \"$SIGN_IDENTITY\" (valid 10 years)"
  cat > "$WORK/cert.cnf" <<EOF
[req]
distinguished_name = dn
prompt = no
x509_extensions = ext
[dn]
CN = $SIGN_IDENTITY
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
EOF
  /usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -sha256 \
    -config "$WORK/cert.cnf" -keyout "$WORK/key.pem" -out "$WORK/cert.pem" 2>/dev/null \
    || die "openssl could not create the certificate"
  local_pass="$(/usr/bin/openssl rand -hex 16)"
  /usr/bin/openssl pkcs12 -export -name "$SIGN_IDENTITY" -inkey "$WORK/key.pem" -in "$WORK/cert.pem" \
    -out "$WORK/identity.p12" -passout "pass:$local_pass" || die "openssl could not export the identity"
  security import "$WORK/identity.p12" -k "$KEYCHAIN" -P "$local_pass" -T /usr/bin/codesign >/dev/null \
    || die "could not import the identity into your login keychain"
  cp "$WORK/cert.pem" "$WORK/trust.pem"
fi

if ! test_sign; then
  if [[ ! -f "$WORK/trust.pem" ]]; then
    security find-certificate -c "$SIGN_IDENTITY" -p "$KEYCHAIN" > "$WORK/trust.pem"
  fi
  log "Trusting \"$SIGN_IDENTITY\" for code signing (macOS asks for your password)"
  security add-trusted-cert -r trustRoot -p codeSign -k "$KEYCHAIN" "$WORK/trust.pem" \
    || die "could not trust the certificate"
  test_sign || die "signing still fails: $(cat "$WORK/codesign.err")"
fi

log "Ready: local builds are signed as \"$SIGN_IDENTITY\", so macOS keeps their permissions between installs."
