#!/usr/bin/env bash

export LC_ALL=C

set -eux

read -r -a CMAKE_EXTRA_FLAGS <<< "$CMAKE_EXTRA_FLAGS"

# The CMake build is not cross compiled: for the jobs running the tests with
# QEMU, only the Autotools build targets the emulated architecture. Don't use
# the cross compiler that might be set for it.
case "$WRAPPER_CMD" in
    qemu-*)
        unset CC
        ;;
esac

if [ "x$HOST" = "xi686-linux-gnu" ]; then
  CMAKE_EXTRA_FLAGS+=("-DCMAKE_C_FLAGS=-m32")
fi

if [ "$WITH_VALGRIND" = "yes" ]; then
  CMAKE_C_FLAGS="-DVALGRIND"
  if [ "${RUNNER_OS}" = "macOS" ]; then
    # The valgrind/memcheck.h header is not in a standard cmake location when
    # installed from the LouisBrunner brew repo, so we need to add it.
    #CMAKE_C_FLAGS="-isystem $(brew --prefix valgrind)/include ${CMAKE_C_FLAGS}"
    CMAKE_C_FLAGS="-isystem /usr/local/include ${CMAKE_C_FLAGS}"
  fi
  CMAKE_EXTRA_FLAGS+=("-DCMAKE_C_FLAGS=${CMAKE_C_FLAGS}")
fi

# "auto" is not a valid value for SECP256K1_ECMULT_GEN_KB and
# SECP256K1_ECMULT_WINDOW_SIZE with cmake.
# In this case we use the default value instead by not setting the cache
# variable on the cmake command line.
ECMULT_GEN_KB_ARG=""
if [ "x$ECMULTGENKB" != "xauto" ]; then
  ECMULT_GEN_KB_ARG="-DSECP256K1_ECMULT_GEN_KB=$ECMULTGENKB"
fi
ECMULT_WINDOW_SIZE_ARG=""
if [ "x$ECMULTWINDOW" != "xauto" ]; then
  ECMULT_WINDOW_SIZE_ARG="-DSECP256K1_ECMULT_WINDOW_SIZE=$ECMULTWINDOW"
fi

mkdir -p buildcmake/install
pushd buildcmake

CMAKE_COMMAND=cmake
${CMAKE_COMMAND} --version

# If CMAKE_EXTRA_FLAGS was the empty string at the beginning of this script,
# and we didn't append anything to it, it is now an empty array which
# for some reason triggers an error with nounset checks enabled (set -u).
# An empty string does not trigger the error.
if [ -z "${CMAKE_EXTRA_FLAGS+set}" ]; then
  CMAKE_EXTRA_FLAGS=""
fi

${CMAKE_COMMAND} -GNinja .. \
  -DCMAKE_INSTALL_PREFIX=install \
  -DSECP256K1_ENABLE_MODULE_ECDH=$ECDH \
  -DSECP256K1_ENABLE_MODULE_MULTISET=$MULTISET \
  -DSECP256K1_ENABLE_MODULE_RECOVERY=$RECOVERY \
  -DSECP256K1_ENABLE_MODULE_SCHNORR=$SCHNORR \
  -DSECP256K1_ENABLE_MODULE_EXTRAKEYS=$SCHNORRSIG \
  -DSECP256K1_ENABLE_MODULE_SCHNORRSIG=$SCHNORRSIG \
  -DSECP256K1_ENABLE_MODULE_ELLSWIFT=$ELLSWIFT \
  -DSECP256K1_ENABLE_ASM=$ASM \
  -DSECP256K1_TEST_OVERRIDE_WIDE_MULTIPLY=$WIDEMUL \
  $ECMULT_WINDOW_SIZE_ARG \
  $ECMULT_GEN_KB_ARG \
  "${CMAKE_EXTRA_FLAGS[@]}"

ninja $CMAKE_TARGET

if [ "$EXAMPLES" = "yes" ]; then
    ninja secp256k1-examples
fi

# Print information about binaries so that we can see that the architecture is correct
file *tests || true
file *bench || true
file libsecp256k1.* || true

# Rebuild precomputed files (if not cross-compiling).
if [ -z "$HOST" ]
then
    ninja clean-precomp clean-secp256k1-testvectors
    ninja gen-precomp gen-secp256k1-testvectors
fi

# Check that no repo files have been modified by the build.
# (This fails for example if the precomp files need to be updated in the repo.)
git diff --exit-code

popd
