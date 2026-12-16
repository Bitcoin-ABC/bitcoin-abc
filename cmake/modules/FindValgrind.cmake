# Copyright (c) 2026 The Bitcoin developers
# Distributed under the MIT software license, see the accompanying
# file COPYING or http://www.opensource.org/licenses/mit-license.php.

#.rst
# FindValgrind
# ------------
#
# Find the Valgrind client request header (valgrind/memcheck.h).
#
# This will define the following variables::
#
#   Valgrind_FOUND - True if the header is found and usable.
#   Valgrind_INCLUDE_DIR - Directory containing valgrind/memcheck.h.

include(BrewHelper)
find_brew_prefix(_Valgrind_BREW_HINT valgrind)

find_path(Valgrind_INCLUDE_DIR
	NAMES valgrind/memcheck.h
	HINTS ${_Valgrind_BREW_HINT}
	PATH_SUFFIXES include
)

if(Valgrind_INCLUDE_DIR)
	include(CheckCSourceCompiles)
	set(CMAKE_REQUIRED_INCLUDES ${Valgrind_INCLUDE_DIR})
	check_c_source_compiles("
		#include <valgrind/memcheck.h>
		#if defined(NVALGRIND)
		#  error \"Valgrind does not support this platform.\"
		#endif

		int main(void) { return 0; }
	" Valgrind_WORKS)
	unset(CMAKE_REQUIRED_INCLUDES)
endif()

include(FindPackageHandleStandardArgs)
find_package_handle_standard_args(Valgrind
	REQUIRED_VARS Valgrind_INCLUDE_DIR Valgrind_WORKS
)

mark_as_advanced(Valgrind_INCLUDE_DIR)
