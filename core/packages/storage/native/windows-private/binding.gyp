{
  'targets': [{
    'target_name': 'windows-private',
    'sources': ['windows-private.cc'],
    'libraries': ['advapi32.lib', 'userenv.lib', 'shell32.lib', 'ole32.lib', 'uuid.lib', 'user32.lib'],
    'defines': ['WIN32_LEAN_AND_MEAN', 'NOMINMAX', '_WIN32_WINNT=0x0A00'],
    'msvs_settings': {
      'VCCLCompilerTool': {
        'ExceptionHandling': 1,
        'AdditionalOptions': ['/std:c++17']
      }
    }
  }]
}
